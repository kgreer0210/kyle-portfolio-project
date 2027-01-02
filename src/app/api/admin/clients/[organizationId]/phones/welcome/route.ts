import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { normalizePhoneNumber } from "@/lib/contactPhones";
import { errorSummary } from "@/lib/safeError";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { SMS_OPT_IN_HOW } from "@/lib/smsConsentStatus";
import type { ResendWelcomeTextResult } from "@/lib/ticketDesk/desk";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

const bodySchema = z.object({ phone: z.string().max(40) });

const resultMessages = {
  sent: "Welcome text sent.",
  opted_out: "Not sent: this number texted STOP. It gets nothing until it texts START.",
  no_consent: `Not sent: no SMS consent is recorded for this number. The client can ${SMS_OPT_IN_HOW}.`,
  texting_off: "Not sent: texting is turned off for this number. Turn it on and save first.",
  not_sent: "Not sent: texting is off or Twilio failed. Try again later.",
} satisfies Record<ResendWelcomeTextResult["status"], string>;

/** Resend the Client setup welcome text to one of the client's saved numbers. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { organizationId } = await params;
  if (!isRowId(organizationId)) return jsonError("Client not found.");
  const body = await parseJsonBody(request, bodySchema);
  if (!body) return jsonError("Invalid request body.");

  const phone = normalizePhoneNumber(body.phone);
  if (!phone) return jsonError("Choose a saved mobile number.");

  try {
    const supabase = createAdminSupabaseClient();
    const { data: saved, error } = await supabase
      .from("contact_phone_numbers")
      .select("id")
      .eq("organization_id", organizationId)
      .eq("phone_e164", phone)
      .maybeSingle();
    if (error) {
      console.error("Welcome text number lookup error:", error.code);
      return jsonError("Unable to load the number.", 500);
    }
    if (!saved) return jsonError("That number isn't saved to this client.", 404);

    const result = await createProductionTicketDesk().resendWelcomeText(phone);
    return NextResponse.json({
      status: result.status,
      message: resultMessages[result.status],
    });
  } catch (error) {
    console.error("Welcome text resend error:", errorSummary(error));
    return jsonError("Unable to send the welcome text.", 500);
  }
}
