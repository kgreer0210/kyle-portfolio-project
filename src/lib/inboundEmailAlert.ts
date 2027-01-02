import { maxTicketAttachmentBytes, maxTicketAttachmentsPerSubmission } from "@/lib/crm";
import { ALERT_EXCERPT_MAX } from "@/lib/ticketDesk/rules";

/** Why an inbound email, or some of its files, didn't reach its Ticket. */
export type UnsavedEmailReason =
  | "unknown_sender"
  | "admin_sender"
  | "sender_not_member"
  | "empty_body"
  | "invalid_attachments"
  | "attachments_missing";

export interface UnsavedEmail {
  /** Resend's ID for the received email: one alert per email. */
  emailId: string;
  reason: UnsavedEmailReason;
  sender: string | null;
  /** The reply's text, quoted only when a member sent it. */
  body: string;
  /** How many files weren't saved. */
  missingFiles: number;
}

const REASONS: Record<Exclude<UnsavedEmailReason, "attachments_missing">, string> = {
  unknown_sender: "sender has no active portal account",
  admin_sender: "admins can't reply by email",
  sender_not_member: "sender isn't a member of this client",
  empty_body: "no new text or files found",
  invalid_attachments: `files refused (limit ${maxTicketAttachmentsPerSubmission} files, ${maxTicketAttachmentBytes / 1024 / 1024} MB each)`,
};

function excerpt(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= ALERT_EXCERPT_MAX ? oneLine : `${oneLine.slice(0, ALERT_EXCERPT_MAX - 1).trimEnd()}…`;
}

/**
 * The two lines of Kyle's Relay alert about an unsaved email reply. The
 * email isn't on the Ticket, so the alert says where to read it. Like an
 * Unmatched text's alert, a sender who may not post is named but never
 * quoted.
 */
export function unsavedEmailAlertLines(email: UnsavedEmail): { text: string; detail: string } {
  const where = "Read it in Resend > Emails > Receiving.";
  const from = email.sender ? `From ${excerpt(email.sender)}.` : "";
  if (email.reason === "attachments_missing") {
    const what = email.missingFiles === 1 ? "1 email attachment" : `${email.missingFiles} email attachments`;
    return { text: `${what} not saved`, detail: where };
  }
  const quote = email.reason === "invalid_attachments" && email.body ? `"${excerpt(email.body)}"` : "";
  return {
    text: `Email reply not saved: ${REASONS[email.reason]}`,
    detail: [from, quote, where].filter(Boolean).join(" "),
  };
}
