/**
 * Twilio for the Business number: webhook signature checks, server-only
 * config, and the SMS gateway adapter for the ticket desk. Server-only:
 * never import this from client components.
 *
 * Hand-rolled (no `twilio` SDK), like the old Retell signature helper: the
 * signature is a base64 HMAC-SHA1 of the URL plus the sorted form params,
 * keyed by the auth token; sending is one REST call.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { normalizePhoneNumber } from "@/lib/contactPhones";
import { SafeOperationError } from "@/lib/safeError";
import type { SmsGateway } from "@/lib/ticketDesk/ports";

export type SmsGatewayMode = "disabled" | "live";

export interface TwilioConfig {
  accountSid: string | null;
  authToken: string;
  messagingServiceSid: string | null;
  /** The Business number, E.164. */
  businessNumber: string | null;
  /** Kyle's personal phone, E.164. Its texts are never client texts or relayed (one auto-answer). */
  kylePersonalPhone: string | null;
  /** `disabled` (the default) logs texts instead of sending them, until A2P approval. */
  smsMode: SmsGatewayMode;
}

type Env = Record<string, string | undefined>;

function readPhone(value: string | undefined): string | null {
  return value?.trim() ? normalizePhoneNumber(value) : null;
}

/**
 * Twilio settings from the environment. Null without an auth token: inbound
 * webhooks can't be verified, so texting is off.
 */
export function getTwilioConfig(env: Env = process.env): TwilioConfig | null {
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  if (!authToken) return null;
  return {
    accountSid: env.TWILIO_ACCOUNT_SID?.trim() || null,
    authToken,
    messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID?.trim() || null,
    businessNumber: readPhone(env.TWILIO_BUSINESS_NUMBER),
    kylePersonalPhone: readPhone(env.KYLE_PERSONAL_PHONE),
    smsMode: env.SMS_GATEWAY_MODE?.trim().toLowerCase() === "live" ? "live" : "disabled",
  };
}

/**
 * Check `X-Twilio-Signature` against the public URL Twilio called and the
 * POSTed form params. Never throws.
 */
export function verifyTwilioSignature(
  authToken: string,
  signature: string | null,
  url: string,
  params: URLSearchParams,
): boolean {
  if (!authToken || !signature) return false;

  const data = [...new Set(params.keys())]
    .sort()
    .reduce((acc, key) => acc + params.getAll(key).map((value) => key + value).join(""), url);
  const expected = createHmac("sha1", authToken).update(data).digest();

  let received: Buffer;
  try {
    received = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  if (received.length !== expected.length) return false;
  return timingSafeEqual(received, expected);
}

/** An empty TwiML reply: Twilio sends nothing back on its own. */
export function emptyTwimlResponse(): Response {
  return new Response("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>", {
    status: 200,
    headers: { "Content-Type": "text/xml" },
  });
}

function safeTwilioCode(code: unknown): string | undefined {
  return typeof code === "number" && Number.isInteger(code) ? String(code) : undefined;
}

/**
 * The desk's SMS gateway. Sends through the Messaging Service from the
 * Business number (which must be in its Sender Pool) when live; otherwise,
 * or when any of those settings is missing, logs and sends nothing.
 */
/** How long a send may take before it counts as failed. */
export const TWILIO_SEND_TIMEOUT_MS = 20_000;

export function createTwilioSmsGateway(
  config: TwilioConfig | null,
  fetchImpl: typeof fetch = fetch,
): SmsGateway {
  return {
    async send({ to, body, statusCallbackUrl }) {
      const live =
        config?.smsMode === "live" &&
        config.accountSid &&
        config.messagingServiceSid &&
        config.businessNumber
          ? config
          : null;
      if (!live) {
        if (config?.smsMode === "live") {
          console.warn("[twilio] SMS_GATEWAY_MODE is live but Twilio is not fully configured");
        }
        // No number, suffix or body: logs never carry who was texted or what.
        console.info("[twilio] SMS gateway disabled; text not sent");
        return { providerMessageId: null };
      }

      const response = await fetchImpl(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(live.accountSid!)}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${live.accountSid}:${live.authToken}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            MessagingServiceSid: live.messagingServiceSid!,
            // Pin the sender: without From, Twilio may pick another pool number.
            From: live.businessNumber!,
            To: to,
            Body: body,
            // Twilio posts this text's delivery status there (signed).
            ...(statusCallbackUrl ? { StatusCallback: statusCallbackUrl } : {}),
          }),
          // Bounded well inside the 60-second reservation a client text
          // holds while it is sent (desk_confirm_client_text).
          signal: AbortSignal.timeout(TWILIO_SEND_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        // Keep only Twilio's numeric error code (e.g. 21610, opted out): the
        // response body echoes the recipient and can quote the message.
        const error = (await response.json().catch(() => null)) as { code?: unknown } | null;
        throw new SafeOperationError("twilio send", safeTwilioCode(error?.code), response.status);
      }
      // Twilio took it (2xx), so it may go out: a body we can't read in
      // time, or one without a MessageSid, is an unknown outcome (no
      // status on the error), never "not sent", which would invite a
      // second send.
      const data = (await response.json().catch(() => null)) as { sid?: unknown } | null;
      if (typeof data?.sid !== "string" || !data.sid) {
        throw new SafeOperationError("twilio send (no MessageSid in the answer)");
      }
      return { providerMessageId: data.sid };
    },
  };
}
