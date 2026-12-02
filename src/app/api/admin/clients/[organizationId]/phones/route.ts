import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import {
  checkContactPhones,
  listContactPhones,
  parseContactPhoneEntries,
  replaceContactPhones,
} from "@/lib/contactPhoneStore";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { welcomeContactNumbers } from "@/lib/ticketDesk/production";

// Entry shapes are checked by parseContactPhoneEntries.
const bodySchema = z.object({ contactPhones: z.array(z.unknown()) });

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

/**
 * Replace a client's contact mobile numbers with the submitted list, so one
 * save covers adding, editing and removing numbers. Newly saved numbers get
 * the welcome text after the response.
 */
export async function PUT(request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { organizationId } = await params;
  if (!isRowId(organizationId)) return jsonError("Client not found.");
  const body = await parseJsonBody(request, bodySchema);
  if (!body) return jsonError("Invalid request body.");

  const entries = parseContactPhoneEntries(body.contactPhones);
  if (!entries) {
    return jsonError("Phone numbers must be a list of contact names and numbers.");
  }

  try {
    const supabase = createAdminSupabaseClient();
    const { data: organization, error: organizationError } = await supabase
      .from("organizations")
      .select("id")
      .eq("id", organizationId)
      .maybeSingle();
    if (organizationError) {
      console.error("Contact phone client lookup error:", organizationError.code);
      return jsonError("Unable to load the client.", 500);
    }
    if (!organization) return jsonError("Client not found.", 404);

    const validation = await checkContactPhones(supabase, organizationId, entries);
    if (!validation.ok) {
      return NextResponse.json(
        {
          error: validation.errors.join(" "),
          errors: validation.errors,
          fieldErrors: validation.fieldErrors,
        },
        { status: 400 },
      );
    }

    const saved = await replaceContactPhones(supabase, organizationId, validation.numbers);
    if (!saved.ok) return jsonError(saved.error, saved.conflict ? 409 : 500);
    after(() => welcomeContactNumbers(saved.welcome));

    return NextResponse.json({
      contactPhones: await listContactPhones(supabase, organizationId),
    });
  } catch (error) {
    console.error(
      "Contact phone save error:",
      error instanceof Error ? error.message : "unknown",
    );
    return jsonError("Unable to save phone numbers.", 500);
  }
}
