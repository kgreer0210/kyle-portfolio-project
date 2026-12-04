import { NextRequest, NextResponse } from "next/server";
import { getSiteUrl } from "@/lib/crm";
import { errorSummary } from "@/lib/safeError";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { textStatusCallbackUrl } from "@/lib/ticketDesk/rules";
import { getTwilioConfig, verifyTwilioSignature } from "@/lib/twilio";

export const runtime = "nodejs";

/**
 * Twilio's status callback for outbound texts (quick replies, Ticket
 * replies, Try again). The desk sets it as each text's StatusCallback, so
 * the signature covers exactly `${NEXT_PUBLIC_SITE_URL}/api/twilio/status`.
 * Rejects bad signatures before anything else, then hands the MessageSid,
 * status and error code to the desk (`recordTextDelivery`), which applies
 * them forward only and ignores SIDs it doesn't know.
 */
export async function POST(request: NextRequest) {
  const config = getTwilioConfig();
  if (!config) {
    return NextResponse.json({ error: "Texting is not configured." }, { status: 503 });
  }

  const rawBody = await request.text();
  const params = new URLSearchParams(rawBody);
  const url = textStatusCallbackUrl(getSiteUrl());
  if (!verifyTwilioSignature(config.authToken, request.headers.get("x-twilio-signature"), url, params)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 403 });
  }

  const providerMessageId = params.get("MessageSid")?.trim() ?? "";
  if (!providerMessageId) {
    // 2xx so Twilio doesn't retry something we will never accept.
    return new Response(null, { status: 204 });
  }

  try {
    await createProductionTicketDesk().recordTextDelivery({
      providerMessageId,
      status: params.get("MessageStatus") ?? "",
      errorCode: params.get("ErrorCode")?.trim() || null,
    });
    return new Response(null, { status: 204 });
  } catch (error) {
    // Nothing half-done: the update is one statement, so Twilio's retry is safe.
    console.error("[twilio] status callback failed:", errorSummary(error));
    return NextResponse.json({ error: "Unable to record the status." }, { status: 500 });
  }
}
