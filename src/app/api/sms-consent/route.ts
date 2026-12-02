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
import {
  buildSmsConsentRecord,
  cleanPageUrl,
  parseSmsConsentInput,
  type SmsConsentFieldErrors,
} from "@/lib/smsConsent";
import {
  resolveSmsConsentText,
  SMS_NOT_OPTED_IN_MESSAGE,
  SMS_OPTED_IN_MESSAGE,
  SMS_STALE_CONSENT_MESSAGE,
  SMS_STOPPED_MESSAGE,
} from "@/data/smsConsent";

/**
 * The /sms opt-in form. Stores a proof-of-consent record for every submission
 * and emails Kyle. It never sends a text message: the SMS campaign is not
 * approved, so nothing here talks to an SMS provider.
 *
 * The page's form posts JSON from the browser. Without JavaScript it posts
 * application/x-www-form-urlencoded, and this route answers with a 303 back to
 * /sms?status=... so the page can show the outcome.
 *
 * Order: origin check, content type, rate limit, then the capped body read
 * and parsing, so rejected requests cost as little as possible.
 */

// Same budget as the contact form: 5 submissions per IP per 15 minutes.
const RATE_LIMIT = { limit: 5, windowSeconds: 15 * 60 };
// The form is a name, a number, and a few short fields; this is generous.
const MAX_BODY_BYTES = 8 * 1024;

const memoryLimiter = createMemoryRateLimiter();

type BodyKind = "json" | "form";

type Outcome =
  | { status: "opted-in" | "not-opted-in" | "stopped" }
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
      status: parsed.ok && parsed.value.consent ? "opted-in" : "not-opted-in",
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
    pageUrl:
      cleanPageUrl(body.pageUrl) ??
      cleanPageUrl(request.headers.get("referer")) ??
      new URL("/sms", request.url).toString(),
    now: new Date(),
  });

  // The record is the proof of consent, so it must be stored before the
  // visitor is told anything succeeded.
  let supabase: ReturnType<typeof createAdminSupabaseClient>;
  try {
    supabase = createAdminSupabaseClient();
    const { error } = await supabase.from("sms_consents").insert(record);
    if (error) {
      console.error("[sms-consent] Failed to store record:", error.code ?? "unknown");
      return { status: "error" };
    }
  } catch (error) {
    console.error("[sms-consent] Failed to store record:", errorName(error));
    return { status: "error" };
  }

  // A checked form never clears an SMS STOP; only texting START does. Tell
  // the visitor when that applies. If the check fails, fall back to the
  // normal message rather than failing a stored submission.
  let optedOutByKeyword: boolean | null = null;
  if (record.consent) {
    try {
      const { data, error } = await supabase.rpc("sms_is_opted_out", {
        p_phone_e164: record.phone_e164,
      });
      if (error) {
        console.error("[sms-consent] Opt-out check failed:", error.code ?? "unknown");
      } else {
        optedOutByKeyword = data === true;
      }
    } catch (error) {
      console.error("[sms-consent] Opt-out check failed:", errorName(error));
    }
  }

  await sendSmsConsentEmail({
    name: record.name,
    phoneE164: record.phone_e164,
    consent: record.consent,
    optedOutByKeyword,
    consentVersion: record.consent_version,
    submittedAt: record.occurred_at,
    ipAddress: record.ip_address,
    userAgent: record.user_agent,
    pageUrl: record.page_url,
  });

  if (!record.consent) return { status: "not-opted-in" };
  return { status: optedOutByKeyword ? "stopped" : "opted-in" };
}

const DONE_MESSAGES = {
  "opted-in": SMS_OPTED_IN_MESSAGE,
  "not-opted-in": SMS_NOT_OPTED_IN_MESSAGE,
  stopped: SMS_STOPPED_MESSAGE,
} as const;

function jsonResponse(outcome: Outcome): NextResponse {
  switch (outcome.status) {
    case "opted-in":
    case "not-opted-in":
    case "stopped":
      return NextResponse.json({
        status: outcome.status,
        consent: outcome.status !== "not-opted-in",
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

  const outcome = await handle(request, kind);
  if (kind === "json") return jsonResponse(outcome);

  const destination = new URL("/sms", request.url);
  destination.searchParams.set(
    "status",
    outcome.status === "too-large" ? "invalid" : outcome.status,
  );
  return NextResponse.redirect(destination, 303);
}
