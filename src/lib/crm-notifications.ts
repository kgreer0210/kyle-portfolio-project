import { Resend } from "resend";
import { BUSINESS_EMAIL, LEGAL_CONTACT_EMAIL, SMS_BUSINESS_NUMBER } from "@/data/contact";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { getAdminNotificationEmails, getSiteUrl } from "@/lib/crm";
import { buildReplyAddress, getInboundConfig } from "@/lib/inboundEmail";
import { escapeHtml } from "@/lib/notifications";
import { dedupeEmails } from "@/lib/emailAddresses";
import { isProfileDisabled } from "@/lib/profileStatus";
import { errorSummary, safeOperationError, SafeOperationError } from "@/lib/safeError";
import type { ProfileStatus } from "@/types/crm";
import type { ClientEmailRecipients, EmailAudience } from "@/lib/ticketDesk/ports";

/**
 * Ticket titles are client-supplied and only trimmed/length-capped on the way in,
 * so they can still carry newlines. Collapse control characters before they reach
 * a mail header rather than trusting the provider to handle it.
 */
function toEmailSubject(value: string) {
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").trim();
}

function getPortalTicketUrl(ticketId: string) {
  return `${getSiteUrl()}/portal/tickets/${ticketId}`;
}

/**
 * Every ticket email needs to lead back into the portal. Without a link, clients
 * reply to the notification itself, which lands in a mailbox instead of on the
 * ticket and leaves the thread out of sync with the real conversation.
 */
/** Reply-To for a ticket email, when inbound email replies are configured. */
function getTicketReplyTo(ticketId: string): string | undefined {
  const config = getInboundConfig();
  return config ? buildReplyAddress(ticketId, config) : undefined;
}

function ticketCallToActionHtml(url: string, label: string) {
  if (getInboundConfig()) {
    return `
      <p style="margin:24px 0;">
        <a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 20px;border-radius:9999px;background:#0b3c6b;color:#ffffff;text-decoration:none;font-weight:600;">${escapeHtml(label)}</a>
      </p>
      <p style="font-size:12px;color:#6b7280;">You can reply directly to this email, or use the link above. Either way your message lands on the ticket.</p>
    `;
  }
  return `
      <p style="margin:24px 0;">
        <a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 20px;border-radius:9999px;background:#0b3c6b;color:#ffffff;text-decoration:none;font-weight:600;">${escapeHtml(label)}</a>
      </p>
      <p style="font-size:12px;color:#6b7280;">Replying to this email won&rsquo;t add your message to the ticket &mdash; please use the link above so everything stays in one place.</p>
    `;
}

function ticketCallToActionText(url: string, label: string) {
  if (getInboundConfig()) {
    return `${label}: ${url}\n\nYou can reply directly to this email, or use the link above. Either way your message lands on the ticket.`;
  }
  return `${label}: ${url}\n\nReplying to this email won't add your message to the ticket - please use the link above so everything stays in one place.`;
}

/**
 * For contacts with no portal account: inbound email accepts replies only
 * from portal members, so their emails never invite a reply or carry the
 * signed reply address. They reach Kyle directly instead.
 */
const DIRECT_CONTACT_TEXT = `To reply, text me at ${SMS_BUSINESS_NUMBER} or email me at ${LEGAL_CONTACT_EMAIL}.`;
const DIRECT_CONTACT_HTML = `<p>To reply, text me at <strong>${escapeHtml(SMS_BUSINESS_NUMBER)}</strong> or email me at <a href="mailto:${escapeHtml(LEGAL_CONTACT_EMAIL)}">${escapeHtml(LEGAL_CONTACT_EMAIL)}</a>.</p>`;

function getResendClient() {
  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    return null;
  }

  return new Resend(apiKey);
}

/**
 * Diagnostics stay content-free: subjects carry ticket titles (which can be a
 * client's own text), recipients are personal data, and the provider's error
 * message can echo either. Logs carry only the operation name and Resend's
 * error name and HTTP status.
 */
async function sendEmail(args: {
  operation: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  idempotencyKey?: string;
  /**
   * Throw a content-free SafeOperationError when Resend refuses the send
   * (not when email is simply unconfigured), so a caller that must know
   * the email went out (the ticket desk's follow-ups) can retry it.
   */
  throwOnFailure?: boolean;
}): Promise<boolean> {
  const resend = getResendClient();

  if (!resend) {
    console.warn("[crm-notifications] RESEND_API_KEY is not set; email skipped", {
      operation: args.operation,
    });
    return false;
  }

  if (args.to.length === 0) {
    return false;
  }

  const { error } = await resend.emails.send(
    {
      from: `KYGR CRM <${BUSINESS_EMAIL}>`,
      to: args.to,
      subject: args.subject,
      html: args.html,
      text: args.text,
      ...(args.replyTo ? { replyTo: args.replyTo } : {}),
    },
    args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : undefined,
  );

  if (error) {
    const { code } = errorSummary({ code: error.name });
    console.error("[crm-notifications] email send failed", {
      operation: args.operation,
      ...(code ? { code } : {}),
      ...(typeof error.statusCode === "number" ? { status: error.statusCode } : {}),
    });
    if (args.throwOnFailure) {
      throw new SafeOperationError(
        args.operation,
        code,
        typeof error.statusCode === "number" ? error.statusCode : undefined,
      );
    }
    return false;
  }

  return true;
}

/**
 * The organization's portal members' emails. Disabled members are listed
 * apart so their addresses get nothing. A failed read throws: without it
 * a disabled member's address could pass as a plain primary contact.
 */
async function getOrganizationMemberEmails(organizationId: string) {
  const supabase = createAdminSupabaseClient();
  const { data, error } = await supabase
    .from("organization_members")
    .select("profiles(email, status)")
    .eq("organization_id", organizationId);

  const active: string[] = [];
  const disabled: string[] = [];
  if (error) {
    throw safeOperationError("listClientEmails", error);
  }
  if (!data) {
    return { active, disabled };
  }

  data.forEach((row) => {
    const profile = (
      row as { profiles?: { email?: string | null; status?: ProfileStatus | null } | null }
    ).profiles;
    if (!profile?.email) return;
    (isProfileDisabled(profile) ? disabled : active).push(profile.email);
  });

  return { active, disabled };
}

export async function sendInviteSentNotification(args: {
  organizationName: string;
  clientEmail: string;
  clientType: "new" | "existing";
}) {
  const recipients = getAdminNotificationEmails();

  await sendEmail({
    operation: "invite_sent",
    to: recipients,
    subject: `CRM invite sent for ${args.organizationName}`,
    html: `
      <p>An invite was sent to <strong>${escapeHtml(args.clientEmail)}</strong> for <strong>${escapeHtml(args.organizationName)}</strong>.</p>
      <p>Client type: ${args.clientType === "existing" ? "Existing client" : "New client"}.</p>
    `,
    text: `An invite was sent to ${args.clientEmail} for ${args.organizationName}. Client type: ${args.clientType}.`,
  });
}

export async function sendInviteAcceptedNotification(args: {
  organizationName?: string;
  clientEmail: string;
  clientName?: string | null;
}) {
  const recipients = getAdminNotificationEmails();
  const clientLabel = args.clientName || args.clientEmail;

  await sendEmail({
    operation: "invite_accepted",
    to: recipients,
    subject: `Client activated portal access: ${clientLabel}`,
    html: `
      <p><strong>${escapeHtml(clientLabel)}</strong> accepted their portal access.</p>
      ${
        args.organizationName
          ? `<p>Organization: <strong>${escapeHtml(args.organizationName)}</strong></p>`
          : ""
      }
    `,
    text: `${clientLabel} accepted portal access.${args.organizationName ? ` Organization: ${args.organizationName}.` : ""}`,
  });
}

/**
 * A public reply on a Ticket, emailed to the client contacts (Kyle gets
 * Relay alerts). `direct` contacts have no portal account: no portal link,
 * no reply invitation or reply address, just how to reach Kyle.
 */
export async function sendTicketReplyEmail(args: {
  to: string[];
  audience: EmailAudience;
  ticketId: string;
  title: string;
  body: string;
}) {
  const excerpt = args.body.slice(0, 500);
  const subject = toEmailSubject(`New reply on ticket: ${args.title}`);

  if (args.audience === "direct") {
    await sendEmail({
      operation: "ticket_reply",
    throwOnFailure: true,
      to: args.to,
      subject,
      html: `
      <p>There&rsquo;s a new reply on your ticket <strong>${escapeHtml(args.title)}</strong>.</p>
      <p>${escapeHtml(excerpt)}</p>
      ${DIRECT_CONTACT_HTML}
    `,
      text: `There's a new reply on your ticket "${args.title}".\n\n${excerpt}\n\n${DIRECT_CONTACT_TEXT}`,
    });
    return;
  }

  const portalUrl = getPortalTicketUrl(args.ticketId);
  await sendEmail({
    operation: "ticket_reply",
    throwOnFailure: true,
    to: args.to,
    replyTo: getTicketReplyTo(args.ticketId),
    subject,
    html: `
      <p>There&rsquo;s a new reply on your ticket <strong>${escapeHtml(args.title)}</strong>.</p>
      <p>${escapeHtml(excerpt)}</p>
      ${ticketCallToActionHtml(portalUrl, "View and reply in the portal")}
    `,
    text: `There's a new reply on your ticket "${args.title}".\n\n${excerpt}\n\n${ticketCallToActionText(portalUrl, "View and reply in the portal")}`,
  });
}

/**
 * Everyone a client email goes to: the organization's portal members and
 * its primary contact email from Client setup (a client created without a
 * portal invite has only that). Deduplicated case-insensitively. Only
 * portal members can reply by email, so the primary contact is a direct
 * contact unless a member uses that address. Disabled members get nothing,
 * even when their address is also the primary contact's.
 */
export async function listClientContactEmails(
  organizationId: string,
): Promise<ClientEmailRecipients> {
  const supabase = createAdminSupabaseClient();
  const [members, { data: organization, error }] = await Promise.all([
    getOrganizationMemberEmails(organizationId),
    supabase
      .from("organizations")
      .select("primary_contact_email")
      .eq("id", organizationId)
      .maybeSingle(),
  ]);
  if (error) {
    console.error("[crm-notifications] primary contact lookup failed:", errorSummary(error));
  }
  const primary = String(
    (organization as { primary_contact_email?: string | null } | null)?.primary_contact_email ?? "",
  ).trim();
  const portalMembers = dedupeEmails(members.active);
  const memberKeys = new Set(
    dedupeEmails([...members.active, ...members.disabled]).map((email) => email.toLowerCase()),
  );
  const directContacts = dedupeEmails(primary ? [primary] : []).filter(
    (email) => !memberKeys.has(email.toLowerCase()),
  );
  return { portalMembers, directContacts };
}


/**
 * The one status email a client gets: their Ticket is Done. Other status
 * changes are silent (see GLOSSARY.md, "Ticket state").
 */
export async function sendTicketDoneEmail(args: {
  to: string[];
  audience: EmailAudience;
  ticketId: string;
  title: string;
}) {
  if (args.to.length === 0) return;
  if (args.audience === "direct") {
    // No portal account: no reply address, no portal link.
    await sendEmail({
      operation: "ticket_done",
    throwOnFailure: true,
      to: args.to,
      subject: toEmailSubject(`Done: ${args.title}`),
      html: `
      <p>Your ticket <strong>${escapeHtml(args.title)}</strong> is done.</p>
      <p>Something not right? Text me at <strong>${escapeHtml(SMS_BUSINESS_NUMBER)}</strong> or email me at <a href="mailto:${escapeHtml(LEGAL_CONTACT_EMAIL)}">${escapeHtml(LEGAL_CONTACT_EMAIL)}</a>.</p>
    `,
      text: `Your ticket "${args.title}" is done. Something not right? Text me at ${SMS_BUSINESS_NUMBER} or email me at ${LEGAL_CONTACT_EMAIL}.`,
    });
    return;
  }
  const portalUrl = getPortalTicketUrl(args.ticketId);
  const replyTo = getTicketReplyTo(args.ticketId);
  // Only promise an email reply reopens the Ticket when one can reach it.
  const reopen = replyTo
    ? "Something not right? Reply to this email and the ticket reopens."
    : "Something not right? Reply on the ticket in the portal and it reopens.";

  await sendEmail({
    operation: "ticket_done",
    throwOnFailure: true,
    to: args.to,
    replyTo,
    subject: toEmailSubject(`Done: ${args.title}`),
    html: `
      <p>Your ticket <strong>${escapeHtml(args.title)}</strong> is done.</p>
      <p>${reopen}</p>
      ${ticketCallToActionHtml(portalUrl, "View ticket")}
    `,
    text: `Your ticket "${args.title}" is done. ${reopen}\n\n${ticketCallToActionText(portalUrl, "View ticket")}`,
  });
}

/**
 * Fallback delivery for portal access when Supabase's built-in invite email
 * can't be used (the address is already registered). Throws whenever the
 * email wasn't sent, unconfigured email included: the admin asked for this
 * one email and must not be told it went out.
 */
export async function sendPortalAccessLinkEmail(args: {
  to: string;
  clientName?: string | null;
  organizationName: string;
  actionLink: string;
}) {
  const greeting = args.clientName ? `Hi ${escapeHtml(args.clientName)},` : "Hi,";

  const sent = await sendEmail({
    operation: "portal_access_link",
    throwOnFailure: true,
    to: [args.to],
    subject: `Your client portal access for ${args.organizationName}`,
    html: `
      <p>${greeting}</p>
      <p>Here's your sign-in link for the <strong>${escapeHtml(args.organizationName)}</strong> client portal. Use it once to set up your access, then you can follow your support tickets and ask for help from there.</p>
      <p style="margin:24px 0;">
        <a href="${escapeHtml(args.actionLink)}" style="display:inline-block;padding:12px 20px;border-radius:9999px;background:#0b3c6b;color:#ffffff;text-decoration:none;font-weight:600;">Set up portal access</a>
      </p>
      <p style="font-size:12px;color:#6b7280;">This link is single-use and expires. If it has expired, reply to this email and we'll send a new one.</p>
    `,
    text: `${args.clientName ? `Hi ${args.clientName},` : "Hi,"}\n\nHere's your sign-in link for the ${args.organizationName} client portal. Use it once to set up your access, then you can follow your support tickets and ask for help from there.\n\n${args.actionLink}\n\nThis link is single-use and expires. If it has expired, reply to this email and we'll send a new one.`,
  });
  if (!sent) {
    throw new SafeOperationError("portal_access_link");
  }
}
