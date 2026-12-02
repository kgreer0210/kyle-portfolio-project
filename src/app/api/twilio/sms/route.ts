import { after, NextRequest, NextResponse } from "next/server";
import { getSiteUrl } from "@/lib/crm";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { emptyTwimlResponse, getTwilioConfig } from "@/lib/twilio";
import { handleInboundSms } from "@/lib/twilioInbound";
import { errorSummary } from "@/lib/safeError";

export const runtime = "nodejs";
export const maxDuration = 60;

const WEBHOOK_PATH = "/api/twilio/sms";

/**
 * Twilio inbound-SMS webhook for the Business number. Configure the
 * Messaging Service's incoming-message webhook as an HTTP POST to exactly
 * `${NEXT_PUBLIC_SITE_URL}/api/twilio/sms`: the signature covers that URL.
 * Rejects bad signatures before anything else, then hands the text to the
 * ticket desk: Kyle's personal phone sends Relay replies, anyone else a
 * client text. Triage and Kyle's alert run after the response.
 */
export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const url = `${getSiteUrl().replace(/\/+$/, "")}${WEBHOOK_PATH}`;

  try {
    const result = await handleInboundSms(
      { rawBody, signature: request.headers.get("x-twilio-signature") },
      {
        config: getTwilioConfig(),
        url,
        receiveClientText: (input) => createProductionTicketDesk().receiveClientText(input),
        receiveRelayReply: (input) => createProductionTicketDesk().receiveRelayReply(input),
        runAfter: (task) => after(task),
      },
    );

    if (result.status === 503) {
      return NextResponse.json({ error: "Texting is not configured." }, { status: 503 });
    }
    if (result.status === 403) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 403 });
    }
    return emptyTwimlResponse();
  } catch (error) {
    // Nothing half-done was committed (each text's writes are one
    // transaction), so Twilio's retry can try again safely.
    console.error("[twilio] inbound SMS failed:", errorSummary(error));
    return NextResponse.json({ error: "Unable to process the text." }, { status: 500 });
  }
}
