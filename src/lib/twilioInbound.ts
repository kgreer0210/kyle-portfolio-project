/**
 * The Twilio inbound-SMS webhook's logic, kept apart from the route so it
 * can be tested with injected dependencies. It verifies the signature
 * before anything else, then hands the text to the ticket desk.
 */
import { normalizePhoneNumber } from "@/lib/contactPhones";
import type { ClientTextInput, ClientTextResult } from "@/lib/ticketDesk/desk";
import { verifyTwilioSignature, type TwilioConfig } from "@/lib/twilio";

export interface InboundSmsDeps {
  config: TwilioConfig | null;
  /** The public URL Twilio called, which the signature covers. */
  url: string;
  receiveClientText(input: ClientTextInput): Promise<ClientTextResult>;
  /** Run work after the response is sent (Next's `after()`). */
  runAfter(task: () => Promise<void>): void;
}

export type InboundSmsOutcome =
  | ClientTextResult["status"]
  | "personal_number"
  | "malformed"
  | "not_configured"
  | "invalid_signature";

export interface InboundSmsResult {
  status: 200 | 403 | 503;
  outcome: InboundSmsOutcome;
}

const MAX_MEDIA = 10;

export async function handleInboundSms(
  request: { rawBody: string; signature: string | null },
  deps: InboundSmsDeps,
): Promise<InboundSmsResult> {
  if (!deps.config) return { status: 503, outcome: "not_configured" };

  const params = new URLSearchParams(request.rawBody);
  if (!verifyTwilioSignature(deps.config.authToken, request.signature, deps.url, params)) {
    return { status: 403, outcome: "invalid_signature" };
  }

  const from = normalizePhoneNumber(params.get("From") ?? "");
  const providerMessageId = params.get("MessageSid")?.trim() ?? "";
  if (!from || !providerMessageId) {
    // Answer 200 so Twilio doesn't retry something we will never accept.
    console.warn("[twilio] inbound SMS without a usable sender or MessageSid; ignored");
    return { status: 200, outcome: "malformed" };
  }

  if (deps.config.kylePersonalPhone && from === deps.config.kylePersonalPhone) {
    // Relay replies arrive here once Relay alerts land; ignored until then.
    console.info(`[twilio] text from Kyle's personal number ignored (${providerMessageId})`);
    return { status: 200, outcome: "personal_number" };
  }

  const mediaCount = Number.parseInt(params.get("NumMedia") ?? "0", 10);
  const result = await deps.receiveClientText({
    from,
    body: params.get("Body") ?? "",
    providerMessageId,
    mediaCount: Number.isFinite(mediaCount) ? Math.min(Math.max(mediaCount, 0), MAX_MEDIA) : 0,
  });

  if (result.status === "opened") {
    deps.runAfter(result.followUp);
  } else if (result.status === "unknown_number") {
    // Unmatched texts get their own handling later; logged only for now.
    console.info(`[twilio] text from an unknown number ignored (${providerMessageId})`);
  }

  return { status: 200, outcome: result.status };
}
