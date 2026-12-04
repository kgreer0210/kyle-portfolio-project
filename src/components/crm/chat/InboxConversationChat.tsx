"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import ChatComposer, { type ChatSendResult } from "./ChatComposer";
import ChatView from "./ChatView";
import { QUICK_REPLY_MAX_LENGTH, type ChatTimelineItem } from "./types";

export interface InboxConversationChatProps {
  organizationId: string;
  organizationName: string;
  /** The admin timeline, built on the server (`inboxChatTimeline`). */
  items: ChatTimelineItem[];
  /** The client's current pending group, if any. */
  pendingGroupId: string | null;
  pendingCount: number;
  /** The send button's label, made on the server ("Text (478) …-1234"). */
  sendLabel: string;
  /** Set when there's nobody to text; shown instead of the box. */
  disabledReason: string | null;
}

async function postJson(url: string, body: unknown): Promise<ChatSendResult> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.ok) return { ok: true };
  const data = (await response.json().catch(() => null)) as { error?: string } | null;
  return { ok: false, error: data?.error ?? "Not sent: something went wrong. Try again." };
}

/**
 * The admin Inbox's per-client conversation: the shared chat view with the
 * quick reply box (a text to the number that last texted, no Ticket) and,
 * while texts are pending, an action bar with No reply needed. The page
 * refreshes after each action; there are no live updates.
 */
export default function InboxConversationChat({
  organizationId,
  organizationName,
  items,
  pendingGroupId,
  pendingCount,
  sendLabel,
  disabledReason,
}: InboxConversationChatProps) {
  const router = useRouter();
  const base = `/api/admin/inbox/${encodeURIComponent(organizationId)}`;
  const [dismissing, setDismissing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const dismissInFlight = useRef(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const retryInFlight = useRef(false);

  async function dismiss() {
    if (!pendingGroupId || dismissInFlight.current) return;
    dismissInFlight.current = true;
    setDismissing(true);
    setActionError(null);
    try {
      const result = await postJson(`${base}/dismiss`, { pendingGroupId });
      if (result.ok) router.refresh();
      else setActionError(result.error);
    } catch {
      setActionError("I couldn't reach the server. Check the connection and try again.");
    } finally {
      dismissInFlight.current = false;
      setDismissing(false);
    }
  }

  /** Try again on a text that wasn't delivered: a new text, then a refresh. */
  async function retry(conversationMessageId: string) {
    if (retryInFlight.current) return;
    retryInFlight.current = true;
    setRetryError(null);
    try {
      const result = await postJson(`${base}/retry`, { conversationMessageId });
      if (result.ok) router.refresh();
      else setRetryError(result.error);
    } catch {
      setRetryError("I couldn't reach the server. Check the connection and try again.");
    } finally {
      retryInFlight.current = false;
    }
  }

  async function sendReply({ body, requestId }: { body: string; requestId: string }) {
    const result = await postJson(`${base}/reply`, { body, requestId });
    if (result.ok) router.refresh();
    return result;
  }

  return (
    <ChatView
      mode="admin"
      items={items}
      bottomGap="1.5rem"
      emptyLabel="No texts yet."
      onRetry={(id) => void retry(id)}
      header={
        <div className="flex min-w-0 items-center gap-3">
          <Link href="/admin/inbox" className="shrink-0 text-sm text-text-secondary hover:text-white">
            ← Inbox
          </Link>
          <h2 className="min-w-0 truncate text-lg font-semibold text-white">{organizationName}</h2>
        </div>
      }
      actionBar={
        <>
          {retryError ? (
            <p role="alert" className="mb-2 text-sm text-red-300">
              {retryError}
            </p>
          ) : null}
          {pendingGroupId && pendingCount > 0 ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-300/40 bg-amber-300/10 px-3 py-2">
            <span className="text-sm font-medium text-amber-100">
              {pendingCount === 1 ? "1 pending text" : `${pendingCount} pending texts`}
            </span>
            <button
              type="button"
              onClick={() => void dismiss()}
              disabled={dismissing}
              className="ml-auto min-h-[40px] rounded-lg border border-amber-300/50 px-3 py-1.5 text-sm font-semibold text-amber-50 hover:bg-amber-300/15 disabled:opacity-50"
            >
              No reply needed
            </button>
            {actionError ? (
              <p role="alert" className="w-full text-sm text-red-300">
                {actionError}
              </p>
            ) : null}
          </div>
          ) : null}
        </>
      }
      composer={
        <ChatComposer
          modes={[
            {
              key: "text",
              label: "Text client",
              sendLabel,
              placeholder: "Text the client",
              disabledReason,
            },
          ]}
          onSend={sendReply}
          maxLength={QUICK_REPLY_MAX_LENGTH}
        />
      }
    />
  );
}
