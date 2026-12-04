import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import type { BillingType } from "@/types/crm";
import { errorSummary } from "@/lib/safeError";

// The welcome text (and, for an older assignment, triage) runs after the response.
export const maxDuration = 60;

interface RouteParams {
  params: Promise<{ unmatchedTextId: string }>;
}

const CONTACT_NAME_MAX = 200;

const bodySchema = z.object({
  organizationId: z.string().trim(),
  contactName: z.string().trim(),
});

/**
 * Kyle assigned an Unmatched text to a client: the desk saves the number to
 * a contact and moves the held texts into the client's conversation as
 * Pending texts. No Ticket opens until Kyle converts them.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { unmatchedTextId } = await params;
  if (!isRowId(unmatchedTextId)) return jsonError("That text no longer exists.");
  const body = await parseJsonBody(request, bodySchema);
  if (!body) return jsonError("Invalid request body.");
  if (!isRowId(body.organizationId)) return jsonError("Choose a client.");
  const { organizationId, contactName } = body;
  if (!contactName || contactName.length > CONTACT_NAME_MAX) {
    return jsonError("Enter the contact's name (up to 200 characters).");
  }

  try {
    const { data: organization, error } = await createAdminSupabaseClient()
      .from("organizations")
      .select("id, name, billing_type")
      .eq("id", organizationId)
      .maybeSingle();
    if (error) throw error;
    if (!organization) return jsonError("That client no longer exists.", 404);

    const result = await createProductionTicketDesk().assignUnmatchedText({
      unmatchedTextId,
      organization: {
        id: organization.id,
        name: organization.name,
        billingType: (organization.billing_type as BillingType | null) ?? null,
      },
      contactName,
    });

    switch (result.status) {
      case "assigned":
        // The welcome text runs after the response.
        after(result.followUp);
        return NextResponse.json(
          { organizationId: result.organizationId, moved: result.moved },
          { status: 201 },
        );
      case "not_found":
        return jsonError("That text no longer exists.", 404);
      case "already_resolved":
        // Assigned by an earlier attempt: send what it may still owe.
        if (result.followUp) after(result.followUp);
        return jsonError(`That text was already ${result.outcome}.`, 409);
      case "number_taken":
        return jsonError("That number is already saved to another client.", 409);
    }
  } catch (error) {
    console.error("Unmatched text assign route error:", errorSummary(error));
    return jsonError("Unable to assign the text.", 500);
  }
}
