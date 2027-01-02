import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { isProfileDisabled } from "@/lib/profileStatus";
import { errorSummary, safeOperationError } from "@/lib/safeError";
import { createAdminSupabaseClient } from "@/lib/supabase";
import type { CrmProfile, ProfileStatus } from "@/types/crm";

interface RouteParams {
  params: Promise<{ organizationId: string; userId: string }>;
}

const bodySchema = z.object({ action: z.enum(["revoke", "restore"]) });

/**
 * Revoke or restore a portal member's access through `profiles.status`.
 * The membership row stays, so access can be restored later.
 */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  let adminId: string;
  try {
    adminId = (await requireApiAdminUser()).user.id;
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { organizationId, userId } = await params;
  if (!isRowId(organizationId)) return jsonError("Client not found.");
  if (!isRowId(userId)) return jsonError("Member not found.");
  const body = await parseJsonBody(request, bodySchema);
  if (!body) return jsonError("Choose whether to revoke or restore access.");

  if (userId.toLowerCase() === adminId.toLowerCase()) {
    return jsonError("You can't change your own access.", 403);
  }

  try {
    const supabase = createAdminSupabaseClient();
    const { data, error } = await supabase
      .from("organization_members")
      .select("user_id, profiles(id, role, status)")
      .eq("organization_id", organizationId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw safeOperationError("loadMember", error);

    const member = (data as { profiles?: Pick<CrmProfile, "id" | "role" | "status"> | null } | null)
      ?.profiles;
    if (!member) return jsonError("That person isn't a member of this client.", 404);
    if (member.role !== "client") {
      return jsonError("An admin's access can't be changed here.", 403);
    }

    const revoking = body.action === "revoke";
    if (revoking === isProfileDisabled(member)) {
      return NextResponse.json({ status: member.status });
    }

    let status: ProfileStatus = "disabled";
    if (!revoking) {
      // Someone who never signed in goes back to `invited`, so their next
      // sign-in link still leads to choosing a password or passkey.
      const { data: found, error: authError } = await supabase.auth.admin.getUserById(member.id);
      if (authError || !found.user) throw safeOperationError("loadMemberSignIn", authError);
      status = found.user.last_sign_in_at ? "active" : "invited";
    }

    let update = supabase
      .from("profiles")
      .update({ status })
      .eq("id", member.id)
      .eq("role", "client");
    // Revoking applies even if an invite was accepted since the read.
    if (!revoking) update = update.eq("status", "disabled");
    const { data: updated, error: updateError } = await update.select("status").maybeSingle();
    if (updateError) throw safeOperationError("updateMemberAccess", updateError);
    if (!updated) {
      return jsonError("This member's access changed meanwhile. Check it and try again.", 409);
    }

    return NextResponse.json({ status });
  } catch (error) {
    console.error("Member access change error:", errorSummary(error));
    return jsonError("Unable to change portal access.", 500);
  }
}
