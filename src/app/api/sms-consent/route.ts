import { NextRequest, NextResponse } from "next/server";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { sendSmsConsentEmail } from "@/lib/notifications";
import { isAllowedFormOrigin } from "@/lib/formOrigin";
import {
  createMemoryRateLimiter,
  getClientIp,
  hashForBucket,
  ipBucketKey,
  longestDenial,
} from "@/lib/rateLimit";
import { getSharedRateLimiter } from "@/lib/sharedRateLimiter";
import { smsFormRedirect } from "@/lib/smsFormNotice";
import {
  buildSmsConsentRecord,
  parseSmsConsentInput,
  smsPageUrlFor,
  type SmsConsentFieldErrors,
} from "@/lib/smsConsent";
import {
  resolveSmsConsentText,
  SMS_CHECKED_MESSAGE,
  SMS_STALE_CONSENT_MESSAGE,
  SMS_UNCHECKED_MESSAGE,
} from "@/data/smsConsent";

/**
 * The /sms opt-in form. Stores a proof-of-consent record for every submission
 * and emails Kyle a notice with only the name and row id. It
 * never sends a text message: the SMS campaign is not approved, so nothing
 * here talks to an SMS provider.
 *
 * The page's form posts JSON from the browser. Without JavaScript it posts
 * application/x-www-form-urlencoded, and this route answers with a 303 to a
 * plain /sms (no query string) plus a one-time cookie holding only a generic
 * notice, so the page can show the outcome without the URL ever saying which
 * way the box went (src/lib/smsFormNotice.ts).
 *
 * Order: origin check, content type, rate limit, then the capped body read
 * and parsing, so rejected requests cost as little as possible.
 *
 * The visitor is not verified, so the response never depends on the number's
 * history: every checked submission gets the same message, and the route
 * never looks up STOP status. A checked form never clears a STOP; Kyle checks
 * sms_is_opted_out before texting.
 */

// Same budget as the contact form: 5 submissions per IP per 15 minutes.
const RATE_LIMIT = { limit: 5, windowSeconds: 15 * 60 };
// The form is a name, a number, and a few short fields; this is generous.
const MAX_BODY_BYTES = 8 * 1024;

const memoryLimiter = createMemoryRateLimiter();

type BodyKind = "json" | "form";

type Outcome =
  | { status: "checked" | "unchecked" }
  | { status: "stale" }
  | { status: "invalid"; errors: SmsConsentFieldErrors }
  | { status: "rate-limited"; retryAfterSeconds: number }
  | { status: "too-large" }
  | { status: "error" };

function bodyKind(request: NextRequest): BodyKind | null {
  const type = (request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (type === "application/json") return "json";
  if (type === "application/x-www-form-urlencoded") return "form";
  return null;
}

/** The body as text, or null when it exceeds MAX_BODY_BYTES. */
async function readCappedText(request: NextRequest): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseBody(text: string, kind: BodyKind): Record<string, unknown> | null {
  if (kind === "json") {
    try {
      const body: unknown = JSON.parse(text);
      return body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  const body: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    if (!(key in body)) body[key] = value;
  }
  return body;
}

async function checkRateLimit(ipAddress: string | null) {
  const { limiter, hashSecret } = getSharedRateLimiter(memoryLimiter, "sms-consent");
  const ipHash = hashForBucket(
    hashSecret,
    "sms-consent-ip",
    ipAddress ? ipBucketKey(ipAddress) : "unknown",
  );
  return longestDenial(
    await limiter.hit([{ key: `sms-ip:${ipHash}`, ...RATE_LIMIT }]),
  );
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

async function handle(request: NextRequest, kind: BodyKind): Promise<Outcome> {
  const ipAddress = getClientIp(request.headers);
  const wait = await checkRateLimit(ipAddress);
  if (wait !== null) return { status: "rate-limited", retryAfterSeconds: wait };

  const text = await readCappedText(request);
  if (text === null) return { status: "too-large" };
  const body = parseBody(text, kind);
  if (!body) return { status: "invalid", errors: {} };

  const parsed = parseSmsConsentInput(body);

  // Honeypot: a bot filled the hidden field. Answer as if it worked, store nothing.
  if (typeof body.website === "string" && body.website.trim() !== "") {
    return {
      status: parsed.ok && parsed.value.consent ? "checked" : "unchecked",
    };
  }

  // The visitor must have seen the wording we store. An unknown or old
  // version means the page is stale: ask for a reload instead of recording
  // different text.
  const consentVersion =
    typeof body.consentVersion === "string" ? body.consentVersion : "";
  const consentText = resolveSmsConsentText(consentVersion);
  if (!consentText) return { status: "stale" };

  if (!parsed.ok) return { status: "invalid", errors: parsed.errors };

  const record = buildSmsConsentRecord({
    submission: parsed.value,
    consentVersion,
    consentText,
    ipAddress,
    userAgent: request.headers.get("user-agent"),
    // Server-owned: never the submitted value or the Referer.
    pageUrl: smsPageUrlFor(request.url),
    now: new Date(),
  });

  // The record is the proof of consent, so it must be stored before the
  // visitor is told anything succeeded.
  let recordId: string;
  try {
    const supabase = createAdminSupabaseClient();
    const { data, error } = await supabase
      .from("sms_consents")
      .insert(record)
      .select("id")
      .single();
    if (error) {
      console.error("[sms-consent] Failed to store record:", error.code ?? "unknown");
      return { status: "error" };
    }
    recordId = typeof data?.id === "string" ? data.id : "unknown";
  } catch (error) {
    console.error("[sms-consent] Failed to store record:", errorName(error));
    return { status: "error" };
  }

  // A notice only: the name and the row id. The number, the box state, and
  // the consent wording never go to the email provider; Kyle reads the full
  // record in Supabase by its id.
  // The record is already stored, so a failed notice doesn't fail the
  // submission. Only the error's name is logged, never its message.
  try {
    await sendSmsConsentEmail({ name: record.name, recordId });
  } catch (error) {
    console.error("[sms-consent] Notice email failed:", errorName(error));
  }

  return { status: record.consent ? "checked" : "unchecked" };
}

const DONE_MESSAGES = {
  checked: SMS_CHECKED_MESSAGE,
  unchecked: SMS_UNCHECKED_MESSAGE,
} as const;

function jsonResponse(outcome: Outcome): NextResponse {
  switch (outcome.status) {
    case "checked":
    case "unchecked":
      return NextResponse.json({
        status: outcome.status,
        consent: outcome.status === "checked",
        message: DONE_MESSAGES[outcome.status],
      });
    case "stale":
      return NextResponse.json(
        { error: SMS_STALE_CONSENT_MESSAGE, code: "stale" },
        { status: 409 },
      );
    case "invalid":
      return NextResponse.json(
        { error: "Please check the highlighted fields.", errors: outcome.errors },
        { status: 400 },
      );
    case "too-large":
      return NextResponse.json({ error: "Request too large." }, { status: 413 });
    case "rate-limited":
      return NextResponse.json(
        {
          error: `Too many requests. Please try again in ${outcome.retryAfterSeconds} seconds.`,
        },
        {
          status: 429,
          headers: { "Retry-After": String(outcome.retryAfterSeconds) },
        },
      );
    case "error":
      return NextResponse.json(
        { error: "An unexpected error occurred. Please try again later." },
        { status: 500 },
      );
  }
}

export async function POST(request: NextRequest) {
  // Cross-site posts are rejected before anything else. Same-origin native
  // form posts carry a matching Origin, so this needs no JavaScript.
  if (!isAllowedFormOrigin(request.headers, request.url)) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  const kind = bodyKind(request);
  if (!kind) {
    return NextResponse.json(
      { error: "Unsupported content type." },
      { status: 415 },
    );
  }

  // Nothing thrown here may escape to Next.js's onRequestError (and Sentry):
  // an error message could quote the submitted name or number. Log only the
  // error's name and answer with the generic error.
  let outcome: Outcome;
  try {
    outcome = await handle(request, kind);
  } catch (error) {
    console.error("[sms-consent] Unexpected failure:", errorName(error));
    outcome = { status: "error" };
  }
  if (kind === "json") return jsonResponse(outcome);

  switch (outcome.status) {
    case "checked":
    case "unchecked":
      return smsFormRedirect("submitted", request.url);
    case "too-large":
      return smsFormRedirect("invalid", request.url);
    default:
      return smsFormRedirect(outcome.status, request.url);
  }
}
