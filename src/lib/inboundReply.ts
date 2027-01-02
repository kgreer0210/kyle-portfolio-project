import {
  extractEmailAddress,
  htmlToText,
  parseReplyAddress,
  stripQuotedReply,
  type InboundConfig,
} from "@/lib/inboundEmail";
import type { UnsavedEmail, UnsavedEmailReason } from "@/lib/inboundEmailAlert";
import {
  attachmentOnlyBody,
  isAutomatedEmail,
  selectInboundAttachments,
  withCheckedType,
  type InboundAttachmentInfo,
  type InboundEmailContent,
} from "@/lib/inboundEmailContent";
import type { ReplyResult } from "@/lib/ticketDesk/desk";
import type { DeskTicket } from "@/lib/ticketDesk/ports";
import { errorSummary, SafeOperationError } from "@/lib/safeError";
import type { ProfileRole } from "@/types/crm";
import { isAdminEmail, maxTicketAttachmentBytes } from "@/lib/crm";

export type { InboundAttachmentInfo };

export interface InboundEventData {
  email_id: string;
  from: string;
  to: string[];
  cc?: string[] | null;
  received_for?: string[] | null;
  message_id: string;
  subject?: string | null;
}

export interface ReplyAuthor {
  id: string;
  email: string;
  role: ProfileRole;
}

/** Every lookup throws when it fails, so the webhook answers 500 and is retried. */
export interface InboundDeps {
  getTicket(ticketId: string): Promise<DeskTicket | null>;
  findProfileByEmail(email: string): Promise<ReplyAuthor | null>;
  isOrganizationMember(userId: string, organizationId: string): Promise<boolean>;
  getEmailContent(emailId: string): Promise<InboundEmailContent>;
  listAttachments(emailId: string): Promise<InboundAttachmentInfo[]>;
  downloadAttachment(info: InboundAttachmentInfo): Promise<File>;
  postReply(args: {
    ticket: DeskTicket;
    author: ReplyAuthor;
    body: string;
    files: File[];
    externalMessageId: string;
  }): Promise<ReplyResult>;
  /** Alert Kyle, at most once per email. False when the alert failed. */
  alertKyle(ticket: DeskTicket, email: UnsavedEmail): Promise<boolean>;
}

export type InboundOutcome =
  /**
   * The reply is on the Ticket. `attachments` counts the files saved with
   * it: 0 when their upload failed after the reply committed
   * (`attachmentsFailed`). `attachmentsSkipped` counts files left out for
   * breaking the per-reply limits.
   */
  | {
      status: "posted";
      ticketId: string;
      attachments: number;
      attachmentsFailed?: true;
      attachmentsSkipped?: number;
    }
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
  /** The reply's attachments were refused; nothing was saved. */
  | { status: "rejected"; ticketId: string; reason: "invalid_attachments" };

const MAX_BODY = 5000;

function replyBody(content: InboundEmailContent): string {
  const rawText = content.text?.trim() ? content.text : content.html ? htmlToText(content.html) : "";
  return stripQuotedReply(rawText).slice(0, MAX_BODY);
}

/**
 * Decide whether an inbound email becomes a ticket reply, then post it.
 * Only `posted` and `duplicate` mean the reply is on the Ticket. Every
 * other outcome ("ignored" before the desk, "rejected" for its
 * attachments) saved nothing and never will, so the route still answers
 * 200 (with `ok: false`) and the provider doesn't retry it.
 *
 * Kyle is alerted when a reply to a real Ticket isn't fully saved, unless
 * it is automated or failed DMARC. The sender is never emailed.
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

  const found = await deps.getTicket(ticketId);
  if (!found) {
    return { status: "ignored", reason: "ticket_not_found" };
  }
  const ticket = found;

  const senderEmail = extractEmailAddress(data.from);
  const automated = (content?: InboundEmailContent) =>
    isAutomatedEmail({ from: senderEmail, subject: data.subject, headers: content?.headers });

  const alertKyle = async (
    content: InboundEmailContent,
    reason: UnsavedEmailReason,
    body: string,
    missingFiles = 0,
  ): Promise<boolean> => {
    if (automated(content) || content.dmarc === "fail") return true;
    return deps.alertKyle(ticket, { emailId: data.email_id, reason, sender: senderEmail, body, missingFiles });
  };

  /** Nothing was saved, so a failed alert can safely be retried. */
  const alertRefusal = async (...args: Parameters<typeof alertKyle>) => {
    if (!(await alertKyle(...args))) throw new SafeOperationError("alertUnsavedEmailReply");
  };

  const refuseSender = async (
    reason: "unknown_sender" | "admin_sender" | "sender_not_member",
  ): Promise<InboundOutcome> => {
    if (!automated()) {
      const content = await deps.getEmailContent(data.email_id);
      await alertRefusal(content, reason, "");
    }
    return { status: "ignored", reason };
  };

  const author = senderEmail ? await deps.findProfileByEmail(senderEmail) : null;
  if (!author) {
    return refuseSender("unknown_sender");
  }

  // Kyle replies from the admin (ADR-0003). An admin sender is refused
  // outright, even when that profile is also a member of the organization:
  // posting it as a client would reopen the Ticket and email the other
  // members. Configured admin addresses count whatever their profile's role.
  if (author.role !== "client" || isAdminEmail(author.email)) {
    return refuseSender("admin_sender");
  }

  // A valid reply address proves the email came from a thread we sent; it
  // doesn't prove who is replying. Only org members may post.
  if (!(await deps.isOrganizationMember(author.id, ticket.organizationId))) {
    return refuseSender("sender_not_member");
  }

  const content = await deps.getEmailContent(data.email_id);
  const body = replyBody(content);
  if (!body && automated(content)) {
    return { status: "ignored", reason: "empty_body" };
  }

  const selection = selectInboundAttachments(await deps.listAttachments(data.email_id), content.html);
  let skipped = selection.skipped;

  const files: File[] = [];
  for (const info of selection.keep) {
    let file: File;
    try {
      file = await deps.downloadAttachment(info);
    } catch (error) {
      // Content-free: a download error can carry the signed URL or filename.
      console.error("[inbound-email] attachment download failed", errorSummary(error));
      throw new SafeOperationError("downloadInboundAttachment");
    }
    if (file.size > maxTicketAttachmentBytes) {
      skipped += 1;
    } else if (file.size > 0) {
      files.push(await withCheckedType(file));
    }
  }

  const rejectAttachments = async (): Promise<InboundOutcome> => {
    await alertRefusal(content, "invalid_attachments", body, skipped + files.length);
    return { status: "rejected", ticketId, reason: "invalid_attachments" };
  };

  if (!body && files.length === 0) {
    if (skipped > 0) return rejectAttachments();
    await alertRefusal(content, "empty_body", "");
    return { status: "ignored", reason: "empty_body" };
  }

  const result = await deps.postReply({
    ticket,
    author,
    body: body || attachmentOnlyBody(files.length),
    files,
    externalMessageId: data.message_id,
  });

  // The reply is saved and a retry would be a duplicate, so a failed alert
  // here is only logged.
  const alertMissing = async (missing: number) => {
    if (missing === 0) return;
    try {
      await alertKyle(content, "attachments_missing", "", missing);
    } catch (error) {
      console.error("[inbound-email] missing attachments alert failed", errorSummary(error));
    }
  };

  switch (result.status) {
    case "posted": {
      const left = skipped > 0 ? { attachmentsSkipped: skipped } : {};
      if (result.attachmentsFailed) {
        await alertMissing(skipped + files.length);
        return { status: "posted", ticketId, attachments: 0, attachmentsFailed: true, ...left };
      }
      await alertMissing(skipped);
      return { status: "posted", ticketId, attachments: files.length, ...left };
    }
    case "duplicate":
      return { status: "duplicate", ticketId };
    case "not_found":
      return { status: "ignored", reason: "ticket_not_found" };
    case "invalid_attachments":
      return rejectAttachments();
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
        warning: outcome.attachmentsFailed
          ? "attachments_failed"
          : outcome.attachmentsSkipped
            ? "attachments_skipped"
            : null,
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
