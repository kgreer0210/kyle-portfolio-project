import {
  extractEmailAddress,
  htmlToText,
  parseReplyAddress,
  stripQuotedReply,
  type InboundConfig,
} from "@/lib/inboundEmail";
import type { ReplyResult } from "@/lib/ticketDesk/desk";
import type { DeskTicket } from "@/lib/ticketDesk/ports";
import { errorSummary } from "@/lib/safeError";
import type { ProfileRole } from "@/types/crm";
import {
  isAdminEmail,
  maxTicketAttachmentBytes,
  maxTicketAttachmentsPerSubmission,
} from "@/lib/crm";

export interface InboundEventData {
  email_id: string;
  from: string;
  to: string[];
  cc?: string[] | null;
  received_for?: string[] | null;
  message_id: string;
}

export interface InboundAttachmentInfo {
  filename: string | null;
  content_type: string;
  content_disposition: string | null;
  size: number;
  download_url: string;
}

export interface ReplyAuthor {
  id: string;
  email: string;
  role: ProfileRole;
}

export interface InboundDeps {
  getTicket(ticketId: string): Promise<DeskTicket | null>;
  findProfileByEmail(email: string): Promise<ReplyAuthor | null>;
  isOrganizationMember(userId: string, organizationId: string): Promise<boolean>;
  getEmailContent(emailId: string): Promise<{ text: string | null; html: string | null }>;
  listAttachments(emailId: string): Promise<InboundAttachmentInfo[]>;
  downloadAttachment(info: InboundAttachmentInfo): Promise<File>;
  postReply(args: {
    ticket: DeskTicket;
    author: ReplyAuthor;
    body: string;
    files: File[];
    externalMessageId: string;
  }): Promise<ReplyResult>;
}

export type InboundOutcome =
  /**
   * The reply is on the Ticket. `attachments` counts the files saved with
   * it: 0 when their upload failed after the reply committed
   * (`attachmentsFailed`).
   */
  | { status: "posted"; ticketId: string; attachments: number; attachmentsFailed?: true }
  | { status: "duplicate"; ticketId: string }
  | {
      status: "ignored";
      reason:
        | "no_reply_address"
        | "ticket_not_found"
        | "unknown_sender"
        | "admin_sender"
        | "sender_not_member"
        | "empty_body";
    }
  /** The desk refused the reply; nothing was saved. */
  | { status: "rejected"; ticketId: string; reason: "invalid_attachments" };

const MAX_BODY = 5000;

/**
 * Decide whether an inbound email becomes a ticket reply, then post it.
 * Only `posted` and `duplicate` mean the reply is on the Ticket. Every
 * other outcome ("ignored" before the desk, "rejected" by it) saved
 * nothing and never will, so the route still answers 200 (with
 * `ok: false`) and the provider doesn't retry it.
 */
export async function handleInboundEmail(
  data: InboundEventData,
  config: InboundConfig,
  deps: InboundDeps,
): Promise<InboundOutcome> {
  const recipients = [...data.to, ...(data.cc ?? []), ...(data.received_for ?? [])];
  const ticketId = parseReplyAddress(recipients, config);
  if (!ticketId) {
    return { status: "ignored", reason: "no_reply_address" };
  }

  const ticket = await deps.getTicket(ticketId);
  if (!ticket) {
    return { status: "ignored", reason: "ticket_not_found" };
  }

  const senderEmail = extractEmailAddress(data.from);
  const author = senderEmail ? await deps.findProfileByEmail(senderEmail) : null;
  if (!author) {
    return { status: "ignored", reason: "unknown_sender" };
  }

  // Kyle replies from the admin (ADR-0003). An admin sender is refused
  // outright, even when that profile is also a member of the organization:
  // posting it as a client would reopen the Ticket and email the other
  // members. Configured admin addresses count whatever their profile's role.
  if (author.role !== "client" || isAdminEmail(author.email)) {
    return { status: "ignored", reason: "admin_sender" };
  }

  // A valid reply address proves the email came from a thread we sent; it
  // doesn't prove who is replying. Only org members may post.
  if (!(await deps.isOrganizationMember(author.id, ticket.organizationId))) {
    return { status: "ignored", reason: "sender_not_member" };
  }

  const content = await deps.getEmailContent(data.email_id);
  const rawText = content.text?.trim() ? content.text : content.html ? htmlToText(content.html) : "";
  const body = stripQuotedReply(rawText).slice(0, MAX_BODY);
  if (!body) {
    return { status: "ignored", reason: "empty_body" };
  }

  const attachmentInfos = (await deps.listAttachments(data.email_id))
    .filter(
      (info) =>
        info.content_disposition !== "inline" &&
        info.size > 0 &&
        info.size <= maxTicketAttachmentBytes,
    )
    .slice(0, maxTicketAttachmentsPerSubmission);

  const files: File[] = [];
  for (const info of attachmentInfos) {
    try {
      files.push(await deps.downloadAttachment(info));
    } catch (error) {
      // Content-free: a download error can carry the signed URL or filename.
      console.error("[inbound-email] attachment download failed", errorSummary(error));
    }
  }

  const result = await deps.postReply({
    ticket,
    author,
    body,
    files,
    externalMessageId: data.message_id,
  });

  switch (result.status) {
    case "posted":
      return result.attachmentsFailed
        ? { status: "posted", ticketId, attachments: 0, attachmentsFailed: true }
        : { status: "posted", ticketId, attachments: files.length };
    case "duplicate":
      return { status: "duplicate", ticketId };
    case "not_found":
      return { status: "ignored", reason: "ticket_not_found" };
    case "invalid_attachments":
      return { status: "rejected", ticketId, reason: "invalid_attachments" };
  }
}

/**
 * The webhook's answer for an outcome. Only a reply that is on the Ticket
 * is `ok`. A refusal is permanent (a retry would be refused the same way),
 * so it still answers 200 and Resend doesn't retry it; only a thrown error
 * answers 500. `warning` is a content-free label for the route to log when
 * the reply, or part of it, wasn't saved.
 */
export function inboundWebhookAnswer(outcome: InboundOutcome): {
  status: 200;
  body: InboundOutcome & { ok: boolean };
  warning: string | null;
} {
  switch (outcome.status) {
    case "posted":
      return {
        status: 200,
        body: { ok: true, ...outcome },
        warning: outcome.attachmentsFailed ? "attachments_failed" : null,
      };
    case "duplicate":
      return { status: 200, body: { ok: true, ...outcome }, warning: null };
    case "ignored":
    case "rejected":
      return {
        status: 200,
        body: { ok: false, ...outcome },
        warning: `${outcome.status}:${outcome.reason}`,
      };
  }
}
