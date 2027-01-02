"use client";

import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import {
  formatFileSize,
  maxTicketAttachmentBytes,
  maxTicketAttachmentsPerSubmission,
  validateAttachmentSelection,
} from "@/lib/crm";
import { attachTicketUploads } from "@/lib/browserTicketUpload";
import ChatComposer, { type ChatSendResult } from "./ChatComposer";
import ChatView from "./ChatView";
import type { ChatTimelineItem } from "./types";

export interface ClientTicketChatProps {
  ticketId: string;
  /** The header's title block (title, badges, cost). */
  heading: ReactNode;
  /**
   * The client timeline, built on the server
   * (`loadTicketChat(..., { audience: "client" })`): public messages only.
   */
  items: ChatTimelineItem[];
}

/** The longest Ticket reply the messages route accepts. */
const REPLY_MAX_LENGTH = 5000;

const OFFLINE = "Not sent: I couldn't reach the server. Check your connection and try again.";

/**
 * The client portal's Ticket page (#191): the shared chat view in client
 * mode (the client's messages on the right, Kyle's on the left) and one
 * reply box that posts a reply on this Ticket, with attachments, through
 * the same route as before (`recordClientReply`). It never sends a
 * visibility, so a client can only ever post a public reply.
 */
export default function ClientTicketChat({ ticketId, heading, items }: ClientTicketChatProps) {
  const router = useRouter();

  async function send({ body, files = [] }: { body: string; files?: File[] }): Promise<ChatSendResult> {
    const fileError = validateAttachmentSelection(files);
    if (fileError) return { ok: false, error: fileError };

    const form = new FormData();
    form.set("body", body);
    const uploadError = await attachTicketUploads(form, files, ticketId);
    if (uploadError) return { ok: false, error: uploadError };

    let response: Response;
    try {
      response = await fetch(`/api/crm/tickets/${encodeURIComponent(ticketId)}/messages`, {
        method: "POST",
        body: form,
      });
    } catch {
      return { ok: false, error: OFFLINE };
    }
    const payload = (await response.json().catch(() => null)) as { error?: string; attachmentError?: string } | null;
    if (!response.ok) return { ok: false, error: payload?.error || "Unable to send your reply." };
    router.refresh();
    return { ok: true, notice: payload?.attachmentError ?? null };
  }

  return (
    <ChatView
      mode="client"
      items={items}
      bottomGap="1.5rem"
      emptyLabel="No messages yet."
      header={heading}
      composer={
        <ChatComposer
          modes={[{ key: "reply", label: "Reply to Kyle", sendLabel: "Send to Kyle", placeholder: "Write a reply" }]}
          onSend={send}
          maxLength={REPLY_MAX_LENGTH}
          attachments
          attachmentHint={`Up to ${maxTicketAttachmentsPerSubmission} files, ${formatFileSize(maxTicketAttachmentBytes)} each.`}
        />
      }
    />
  );
}
