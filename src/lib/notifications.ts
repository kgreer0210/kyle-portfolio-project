import { Resend } from "resend";
import { BUSINESS_EMAIL } from "@/data/contact";
import { formatUsPhone } from "./chatContact";
import { SafeOperationError } from "./safeError";
import type { Qualification } from "./leadQualification";

/* ------------------------------------------------------------------ */
/*  Contact form lead notifications                                    */
/* ------------------------------------------------------------------ */

export interface ContactLeadNotificationData {
  name: string;
  email: string;
  subject: string;
  message: string;
  /** Null when the AI qualification pass failed or was skipped. */
  qualification: Qualification | null;
}

function tierBadgeColor(tier: "high" | "medium" | "low" | null): string {
  if (tier === "high") return "#00cc66";
  if (tier === "medium") return "#ffa500";
  return "#888888";
}

function tierDiscordColor(tier: "high" | "medium" | "low" | null): number {
  if (tier === "high") return 0x00cc66;
  if (tier === "medium") return 0xffa500;
  return 0x888888;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Sends the qualified-lead email via Resend. This REPLACES the old raw-only
 * contact-form email: the raw submission is included at the bottom of this
 * email so Kyle still has everything in one place, no duplicate notifications.
 */
export async function sendContactLeadEmail(
  data: ContactLeadNotificationData,
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error(
        "RESEND_API_KEY not configured, skipping contact lead email",
      );
      return;
    }

    const resend = new Resend(apiKey);
    const to = process.env.CONTACT_EMAIL || BUSINESS_EMAIL;
    const q = data.qualification;
    const tier = q?.score_tier ?? null;
    const tierLabel = tier ? tier.toUpperCase() : "UNQUALIFIED";
    const color = tierBadgeColor(tier);

    const subjectPrefix = tier ? `[${tierLabel}] ` : "";
    const subjectLine = `${subjectPrefix}New lead: ${data.name} — ${data.subject}`;

    const qualRows = q
      ? `
          <tr><td style="padding: 8px; font-weight: bold;">Score</td><td style="padding: 8px;"><span style="color: ${color}; font-weight: bold;">${q.overall_score}/100 (${tierLabel})</span></td></tr>
          <tr><td style="padding: 8px; font-weight: bold;">Intent</td><td style="padding: 8px;">${escapeHtml(q.intent)}</td></tr>
          <tr><td style="padding: 8px; font-weight: bold;">Project Type</td><td style="padding: 8px;">${escapeHtml(q.project_type)}</td></tr>
          <tr><td style="padding: 8px; font-weight: bold;">Project Fit</td><td style="padding: 8px;">${q.project_fit_score}/100</td></tr>
          <tr><td style="padding: 8px; font-weight: bold;">Seriousness</td><td style="padding: 8px;">${q.seriousness_score}/100</td></tr>
          <tr><td style="padding: 8px; font-weight: bold;">Budget Signal</td><td style="padding: 8px;">${escapeHtml(q.budget_signal)}</td></tr>
          <tr><td style="padding: 8px; font-weight: bold;">Timeline</td><td style="padding: 8px;">${escapeHtml(q.timeline)}</td></tr>
        `
      : `<tr><td style="padding: 8px; color: #888;" colspan="2">AI qualification was not available for this submission.</td></tr>`;

    const reasoningBlock = q
      ? `
          <h3 style="color: #333; margin-top: 24px;">Reasoning</h3>
          <p style="background-color: #f5f5f5; padding: 15px; border-radius: 5px; margin: 0;">${escapeHtml(q.reasoning)}</p>
          <h3 style="color: #333; margin-top: 24px;">Recommended next step</h3>
          <p style="background-color: #fffbe6; padding: 15px; border-radius: 5px; margin: 0; border-left: 3px solid ${color};">${escapeHtml(q.recommended_action)}</p>
        `
      : "";

    await resend.emails.send({
      from: `KYGR Lead Alerts <${BUSINESS_EMAIL}>`,
      to,
      replyTo: data.email,
      subject: subjectLine,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto;">
          <h2 style="color: #0094c6;">New contact-form lead</h2>
          <table style="width: 100%; border-collapse: collapse;">
            <tr><td style="padding: 8px; font-weight: bold;">From</td><td style="padding: 8px;">${escapeHtml(data.name)} &lt;${escapeHtml(data.email)}&gt;</td></tr>
            <tr><td style="padding: 8px; font-weight: bold;">Subject</td><td style="padding: 8px;">${escapeHtml(data.subject)}</td></tr>
            ${qualRows}
          </table>
          ${reasoningBlock}
          <hr style="border: none; border-top: 1px solid #ccc; margin: 24px 0;" />
          <h3 style="color: #333;">Original message</h3>
          <div style="background-color: #f5f5f5; padding: 15px; border-radius: 5px;">
            <p style="white-space: pre-wrap; margin: 0;">${escapeHtml(data.message)}</p>
          </div>
          <p style="margin-top: 24px; color: #666; font-size: 12px;">
            Sent from your portfolio contact form. Reply directly to this email to respond to ${escapeHtml(data.name)}.
          </p>
        </div>
      `,
      text: [
        `${subjectPrefix}New contact-form lead`,
        "",
        `From: ${data.name} <${data.email}>`,
        `Subject: ${data.subject}`,
        ...(q
          ? [
              "",
              `Score: ${q.overall_score}/100 (${tierLabel})`,
              `Intent: ${q.intent}`,
              `Project type: ${q.project_type}`,
              `Project fit: ${q.project_fit_score}/100`,
              `Seriousness: ${q.seriousness_score}/100`,
              `Budget signal: ${q.budget_signal}`,
              `Timeline: ${q.timeline}`,
              "",
              `Reasoning: ${q.reasoning}`,
              `Recommended: ${q.recommended_action}`,
            ]
          : ["", "AI qualification was not available for this submission."]),
        "",
        "--- Original message ---",
        data.message,
      ].join("\n"),
    });
  } catch (error) {
    console.error("Failed to send contact lead email:", error);
  }
}

/**
 * Posts the qualified-lead embed to Discord, color-coded by score tier.
 */
export async function sendContactLeadDiscord(
  data: ContactLeadNotificationData,
): Promise<void> {
  try {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl) return;

    const q = data.qualification;
    const tier = q?.score_tier ?? null;
    const tierLabel = tier ? tier.toUpperCase() : "UNQUALIFIED";

    const embed = {
      title: `📩 ${tierLabel} contact-form lead`,
      color: tierDiscordColor(tier),
      fields: [
        { name: "Name", value: data.name, inline: true },
        { name: "Email", value: data.email, inline: true },
        { name: "Subject", value: data.subject, inline: true },
        ...(q
          ? [
              {
                name: "Score",
                value: `${q.overall_score}/100`,
                inline: true,
              },
              { name: "Intent", value: q.intent, inline: true },
              { name: "Project Type", value: q.project_type, inline: true },
              { name: "Budget", value: q.budget_signal, inline: true },
              { name: "Timeline", value: q.timeline, inline: true },
              {
                name: "Project Fit",
                value: `${q.project_fit_score}/100`,
                inline: true,
              },
              {
                name: "Reasoning",
                value: q.reasoning.slice(0, 1024),
              },
              {
                name: "Recommended",
                value: q.recommended_action.slice(0, 1024),
              },
            ]
          : [
              {
                name: "Note",
                value: "AI qualification unavailable for this submission.",
              },
            ]),
        {
          name: "Message",
          value: data.message.slice(0, 1024),
        },
      ],
      timestamp: new Date().toISOString(),
    };

    await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    });
  } catch (error) {
    console.error("Failed to send contact lead Discord notification:", error);
  }
}

/**
 * Fan out a qualified contact-form lead to both Email and Discord. Each
 * underlying helper already swallows its own errors so one failing channel
 * won't block the other.
 */
export async function sendContactLeadNotifications(
  data: ContactLeadNotificationData,
): Promise<void> {
  await Promise.all([sendContactLeadEmail(data), sendContactLeadDiscord(data)]);
}

/* ------------------------------------------------------------------ */
/*  Chat assistant digest notifications                                */
/* ------------------------------------------------------------------ */

export interface ChatDigestEmailData {
  conversationId: string;
  visitorName: string | null;
  visitorEmail: string | null;
  /** E.164, e.g. +14045550199. */
  visitorPhone?: string | null;
  startedAt: string;
  endedAt: string;
  /** Ordered chronologically: oldest message first. */
  transcript: Array<{ role: "user" | "assistant" | "system"; content: string }>;
  scoring: {
    intent: string;
    project_type: string;
    project_fit_score: number;
    seriousness_score: number;
    budget_signal: string;
    timeline: string;
    summary: string;
    recommended_action: string;
    overall_score: number;
    score_tier: "high" | "medium" | "low";
  } | null;
}

function formatTranscriptForEmailHtml(
  transcript: ChatDigestEmailData["transcript"],
): string {
  return transcript
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => {
      const speaker =
        m.role === "user" ? "Visitor" : "Kyle's AI";
      const bg = m.role === "user" ? "#eef6fb" : "#f5f5f5";
      return `
        <div style="margin: 8px 0; padding: 10px 12px; background: ${bg}; border-radius: 6px;">
          <div style="font-weight: bold; color: #555; font-size: 12px; margin-bottom: 4px;">${speaker}</div>
          <div style="white-space: pre-wrap; font-size: 14px;">${escapeHtml(m.content)}</div>
        </div>
      `;
    })
    .join("");
}

function formatTranscriptForEmailText(
  transcript: ChatDigestEmailData["transcript"],
): string {
  return transcript
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => `${m.role === "user" ? "Visitor" : "Kyle's AI"}: ${m.content}`)
    .join("\n\n");
}

/**
 * Builds the digest subject, HTML, and plain-text bodies. Pure so the contact
 * block and transcript can be tested without sending anything.
 */
export function buildChatDigestEmail(data: ChatDigestEmailData): {
  subject: string;
  html: string;
  text: string;
} {
  const visitorLabel = data.visitorName || "Anonymous visitor";
  const phone = data.visitorPhone ? formatUsPhone(data.visitorPhone) : null;
  const s = data.scoring;
  const tier = s?.score_tier ?? null;
  const tierLabel = tier ? tier.toUpperCase() : "UNQUALIFIED";
  const color = tierBadgeColor(tier);

  const subjectPrefix = tier ? `[${tierLabel}] ` : "";
  const subject = `${subjectPrefix}Chat: ${visitorLabel}${data.visitorEmail ? ` <${data.visitorEmail}>` : ""}${!data.visitorEmail && phone ? ` ${phone}` : ""}`;

  const scoringRows = s
    ? `
        <tr><td style="padding: 8px; font-weight: bold;">Score</td><td style="padding: 8px;"><span style="color: ${color}; font-weight: bold;">${s.overall_score}/100 (${tierLabel})</span></td></tr>
        <tr><td style="padding: 8px; font-weight: bold;">Intent</td><td style="padding: 8px;">${escapeHtml(s.intent)}</td></tr>
        <tr><td style="padding: 8px; font-weight: bold;">Project Type</td><td style="padding: 8px;">${escapeHtml(s.project_type)}</td></tr>
        <tr><td style="padding: 8px; font-weight: bold;">Project Fit</td><td style="padding: 8px;">${s.project_fit_score}/100</td></tr>
        <tr><td style="padding: 8px; font-weight: bold;">Seriousness</td><td style="padding: 8px;">${s.seriousness_score}/100</td></tr>
        <tr><td style="padding: 8px; font-weight: bold;">Budget Signal</td><td style="padding: 8px;">${escapeHtml(s.budget_signal)}</td></tr>
        <tr><td style="padding: 8px; font-weight: bold;">Timeline</td><td style="padding: 8px;">${escapeHtml(s.timeline)}</td></tr>
      `
    : `<tr><td style="padding: 8px; color: #888;" colspan="2">AI scoring was not available for this conversation.</td></tr>`;

  const summaryBlock = s
    ? `
        <h3 style="color: #333; margin-top: 24px;">Summary</h3>
        <p style="background-color: #f5f5f5; padding: 15px; border-radius: 5px; margin: 0;">${escapeHtml(s.summary)}</p>
        <h3 style="color: #333; margin-top: 24px;">Recommended next step</h3>
        <p style="background-color: #fffbe6; padding: 15px; border-radius: 5px; margin: 0; border-left: 3px solid ${color};">${escapeHtml(s.recommended_action)}</p>
      `
    : "";

  const transcriptHtml = formatTranscriptForEmailHtml(data.transcript);
  const transcriptText = formatTranscriptForEmailText(data.transcript);

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 720px; margin: 0 auto;">
      <h2 style="color: #0094c6;">New chat conversation</h2>
      <table style="width: 100%; border-collapse: collapse;">
        <tr><td style="padding: 8px; font-weight: bold;">Visitor</td><td style="padding: 8px;">${escapeHtml(visitorLabel)}${data.visitorEmail ? ` &lt;${escapeHtml(data.visitorEmail)}&gt;` : ""}</td></tr>
        ${phone ? `<tr><td style="padding: 8px; font-weight: bold;">Phone</td><td style="padding: 8px;">${escapeHtml(phone)}</td></tr>` : ""}
        <tr><td style="padding: 8px; font-weight: bold;">Started</td><td style="padding: 8px;">${escapeHtml(data.startedAt)}</td></tr>
        <tr><td style="padding: 8px; font-weight: bold;">Ended</td><td style="padding: 8px;">${escapeHtml(data.endedAt)}</td></tr>
        <tr><td style="padding: 8px; font-weight: bold;">Conversation ID</td><td style="padding: 8px; font-family: monospace; font-size: 12px;">${escapeHtml(data.conversationId)}</td></tr>
        ${scoringRows}
      </table>
      ${summaryBlock}
      <hr style="border: none; border-top: 1px solid #ccc; margin: 24px 0;" />
      <h3 style="color: #333;">Full transcript</h3>
      <div>${transcriptHtml}</div>
      <p style="margin-top: 24px; color: #666; font-size: 12px;">
        Sent from your site chat widget. Reply directly to this email to respond to ${escapeHtml(visitorLabel)}.
      </p>
    </div>
  `;

  const text = [
    `${subjectPrefix}New chat conversation`,
    "",
    `Visitor: ${visitorLabel}${data.visitorEmail ? ` <${data.visitorEmail}>` : ""}`,
    ...(phone ? [`Phone: ${phone}`] : []),
    `Started: ${data.startedAt}`,
    `Ended: ${data.endedAt}`,
    `Conversation ID: ${data.conversationId}`,
    ...(s
      ? [
          "",
          `Score: ${s.overall_score}/100 (${tierLabel})`,
          `Intent: ${s.intent}`,
          `Project type: ${s.project_type}`,
          `Project fit: ${s.project_fit_score}/100`,
          `Seriousness: ${s.seriousness_score}/100`,
          `Budget signal: ${s.budget_signal}`,
          `Timeline: ${s.timeline}`,
          "",
          `Summary: ${s.summary}`,
          `Recommended: ${s.recommended_action}`,
        ]
      : ["", "AI scoring was not available for this conversation."]),
    "",
    "--- Transcript ---",
    transcriptText,
  ].join("\n");

  return { subject, html, text };
}

/**
 * Sends the chat digest email via Resend. Mirrors the contact-form lead
 * email structure: AI scoring at the top, full transcript at the bottom,
 * everything in one place so Kyle can triage in his inbox.
 */
export async function sendChatDigestEmail(
  data: ChatDigestEmailData,
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error(
        "RESEND_API_KEY not configured, skipping chat digest email",
      );
      return;
    }

    const resend = new Resend(apiKey);
    const to = process.env.CONTACT_EMAIL || BUSINESS_EMAIL;
    const { subject, html, text } = buildChatDigestEmail(data);

    await resend.emails.send({
      from: `KYGR Chat Alerts <${BUSINESS_EMAIL}>`,
      to,
      replyTo: data.visitorEmail || undefined,
      subject,
      html,
      text,
    });
  } catch (error) {
    console.error("Failed to send chat digest email:", error);
  }
}

/* ------------------------------------------------------------------ */
/*  SMS opt-in notifications                                           */
/* ------------------------------------------------------------------ */

/**
 * What Kyle's /sms notice may contain: the submitter's name and the
 * sms_consents row id, nothing else. The mobile number, whether the box was
 * checked, and the consent wording are SMS opt-in data, which /privacy
 * promises goes to no third party except the texting provider (Twilio), so
 * none of it goes to the email provider. Kyle reads the full record in
 * Supabase by its id.
 */
export interface SmsConsentEmailData {
  name: string;
  /** The sms_consents row id. */
  recordId: string;
}

export function buildSmsConsentEmail(data: SmsConsentEmailData): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = `SMS form: ${data.name}`;
  const rows: Array<[string, string]> = [
    ["Name", data.name],
    ["Record id", data.recordId],
  ];
  const footer =
    "The full record is in Supabase: sms_consents, by this record id. No text message was sent.";

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto;">
      <h2 style="color: #0094c6;">New /sms form submission</h2>
      <table style="width: 100%; border-collapse: collapse;">
        ${rows
          .map(
            ([label, value]) =>
              `<tr><td style="padding: 8px; font-weight: bold; vertical-align: top;">${escapeHtml(label)}</td><td style="padding: 8px;">${escapeHtml(value)}</td></tr>`,
          )
          .join("")}
      </table>
      <p style="margin-top: 24px; color: #666; font-size: 12px;">
        ${escapeHtml(footer)}
      </p>
    </div>
  `;

  const text = [
    "New /sms form submission",
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    footer,
  ].join("\n");

  return { subject, html, text };
}

/** Emails Kyle about an /sms submission. Never throws. */
export async function sendSmsConsentEmail(
  data: SmsConsentEmailData,
): Promise<void> {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("RESEND_API_KEY not configured, skipping SMS consent email");
      return;
    }

    const resend = new Resend(apiKey);
    const to = process.env.CONTACT_EMAIL || BUSINESS_EMAIL;
    const { subject, html, text } = buildSmsConsentEmail(data);

    const { error } = await resend.emails.send({
      from: `KYGR Lead Alerts <${BUSINESS_EMAIL}>`,
      to,
      subject,
      html,
      text,
    });
    // Log only safe identifiers: never the name, number, or a raw error body.
    if (error) {
      console.error("[sms-consent] Resend rejected the notification email:", error.name);
    }
  } catch (error) {
    console.error(
      "[sms-consent] Failed to send notification email:",
      error instanceof Error ? error.name : "unknown",
    );
  }
}

/* ------------------------------------------------------------------ */
/*  Relay alert fallback                                               */
/* ------------------------------------------------------------------ */

export function isDiscordConfigured(): boolean {
  return Boolean(process.env.DISCORD_WEBHOOK_URL);
}

/**
 * Posts a Relay alert that couldn't be texted or emailed. The caller passes
 * only a generic notice and an admin link. Throws a content-free
 * SafeOperationError with Discord's status when refused; a timeout or lost
 * connection throws without one.
 */
export async function sendRelayFallbackDiscord(
  data: { text: string; url: string },
  timeoutMs: number,
): Promise<void> {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) throw new SafeOperationError("relay_fallback_discord", undefined, 503);
  let url: URL;
  try {
    url = new URL(webhookUrl);
  } catch {
    throw new SafeOperationError("relay_fallback_discord", undefined, 400);
  }
  // Without wait=true Discord answers before saving, hiding failures.
  url.searchParams.set("wait", "true");
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: `${data.text}\n${data.url}`,
      allowed_mentions: { parse: [] },
      flags: 4, // SUPPRESS_EMBEDS
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new SafeOperationError("relay_fallback_discord", undefined, response.status);
}
