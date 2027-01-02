/**
 * The Twilio inbound-SMS webhook's logic, kept apart from the route so it
 * can be tested with injected dependencies. It verifies the signature
 * before anything else, then hands the text to the ticket desk.
 */
import { normalizePhoneNumber } from "@/lib/contactPhones";
import type {
  ClientTextInput,
  ClientTextResult,
  KylePhoneTextInput,
  KylePhoneTextResult,
} from "@/lib/ticketDesk/desk";
import { parseOptOutType } from "@/lib/ticketDesk/rules";
import { verifyTwilioSignature, type TwilioConfig } from "@/lib/twilio";

export interface InboundSmsDeps {
  config: TwilioConfig | null;
  /** The public URL Twilio called, which the signature covers. */
  url: string;
  receiveClientText(input: ClientTextInput): Promise<ClientTextResult>;
  /** A text from Kyle's personal phone: a keyword, or one auto-answer. */
  receiveKylePhoneText(input: KylePhoneTextInput): Promise<KylePhoneTextResult>;
}

export type InboundSmsOutcome =
  | ClientTextResult["status"]
  | `kyle_${KylePhoneTextResult["status"]}`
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

  // Sent only when Advanced Opt-Out matched one of its keywords.
  const optOutType = parseOptOutType(params.get("OptOutType"));
  const optOut = optOutType ? { optOutType } : {};

  if (deps.config.kylePersonalPhone && from === deps.config.kylePersonalPhone) {
    // Kyle's personal phone: never a client text, and never relayed.
    const handled = await deps.receiveKylePhoneText({
      body: params.get("Body") ?? "",
      providerMessageId,
      ...optOut,
    });
    return { status: 200, outcome: `kyle_${handled.status}` };
  }

  const mediaCount = Number.parseInt(params.get("NumMedia") ?? "0", 10);
  const result = await deps.receiveClientText({
    from,
    to: normalizePhoneNumber(params.get("To") ?? "") || null,
    body: params.get("Body") ?? "",
    providerMessageId,
    mediaCount: Number.isFinite(mediaCount) ? Math.min(Math.max(mediaCount, 0), MAX_MEDIA) : 0,
    ...optOut,
  });

  return { status: 200, outcome: result.status };
}
