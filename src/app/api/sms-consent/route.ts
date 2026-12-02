import { NextRequest, NextResponse } from "next/server";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { sendSmsConsentEmail } from "@/lib/notifications";
import { createMemoryRateLimiter, getClientIp } from "@/lib/rateLimit";
import {
  buildSmsConsentRecord,
  cleanPageUrl,
  parseSmsConsentInput,
  type SmsConsentFieldErrors,
} from "@/lib/smsConsent";
import {
  SMS_NOT_OPTED_IN_MESSAGE,
  SMS_OPTED_IN_MESSAGE,
} from "@/data/smsConsent";

/**
 * The /sms opt-in form. Stores a proof-of-consent record for every submission
 * and emails Kyle. It never sends a text message: the SMS campaign is not
 * approved, so nothing here talks to an SMS provider.
 *
 * The page's form posts JSON from the browser. Without JavaScript it posts
 * form data, and this route answers with a 303 back to /sms?status=... so the
 * page can show the outcome.
 */

// Same budget as the contact form: 5 submissions per IP per 15 minutes.
const RATE_LIMIT = { limit: 5, windowSeconds: 15 * 60 };
const rateLimiter = createMemoryRateLimiter();

type Outcome =
  | { status: "opted-in" | "not-opted-in" }
  | { status: "invalid"; errors: SmsConsentFieldErrors }
  | { status: "rate-limited"; retryAfterSeconds: number }
  | { status: "error" };

function isJsonRequest(request: NextRequest): boolean {
  return (request.headers.get("content-type") ?? "").includes("application/json");
}

async function readBody(
  request: NextRequest,
  json: boolean,
): Promise<Record<string, unknown> | null> {
  try {
    if (json) {
      const body: unknown = await request.json();
      return body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    }
    const form = await request.formData();
    const body: Record<string, unknown> = {};
    for (const [key, value] of form.entries()) {
      if (typeof value === "string") body[key] = value;
    }
    return body;
  } catch {
    return null;
  }
}

async function handle(
  request: NextRequest,
  body: Record<string, unknown> | null,
): Promise<Outcome> {
  if (!body) return { status: "invalid", errors: {} };

  const parsed = parseSmsConsentInput(body);

  // Honeypot: a bot filled the hidden field. Answer as if it worked, store nothing.
  if (typeof body.website === "string" && body.website.trim() !== "") {
    return {
      status: parsed.ok && parsed.value.consent ? "opted-in" : "not-opted-in",
    };
  }

  const ipAddress = getClientIp(request.headers);
  const [limit] = await rateLimiter.hit([
    { key: `sms-consent:${ipAddress ?? "unknown"}`, ...RATE_LIMIT },
  ]);
  if (!limit.allowed) {
    return { status: "rate-limited", retryAfterSeconds: limit.retryAfterSeconds };
  }

  if (!parsed.ok) return { status: "invalid", errors: parsed.errors };

  const record = buildSmsConsentRecord({
    submission: parsed.value,
    ipAddress,
    userAgent: request.headers.get("user-agent"),
    pageUrl: cleanPageUrl(body.pageUrl) ?? cleanPageUrl(request.headers.get("referer")),
    now: new Date(),
  });

  // The record is the proof of consent, so it must be stored before the
  // visitor is told anything succeeded.
  try {
    const { error } = await createAdminSupabaseClient()
      .from("sms_consents")
      .insert(record);
    if (error) {
      console.error("Failed to store SMS consent record:", error.code ?? "unknown");
      return { status: "error" };
    }
  } catch (error) {
    console.error("Failed to store SMS consent record:", error);
    return { status: "error" };
  }

  await sendSmsConsentEmail({
    name: record.name,
    phoneE164: record.phone_e164,
    consent: record.consent,
    consentVersion: record.consent_version,
    submittedAt: record.submitted_at,
    ipAddress: record.ip_address,
    userAgent: record.user_agent,
    pageUrl: record.page_url,
  });

  return { status: record.consent ? "opted-in" : "not-opted-in" };
}

function jsonResponse(outcome: Outcome): NextResponse {
  switch (outcome.status) {
    case "opted-in":
      return NextResponse.json({ consent: true, message: SMS_OPTED_IN_MESSAGE });
    case "not-opted-in":
      return NextResponse.json({ consent: false, message: SMS_NOT_OPTED_IN_MESSAGE });
    case "invalid":
      return NextResponse.json(
        { error: "Please check the highlighted fields.", errors: outcome.errors },
        { status: 400 },
      );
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
  const json = isJsonRequest(request);
  const outcome = await handle(request, await readBody(request, json));

  if (json) return jsonResponse(outcome);

  const destination = new URL("/sms", request.url);
  destination.searchParams.set("status", outcome.status);
  return NextResponse.redirect(destination, 303);
}
