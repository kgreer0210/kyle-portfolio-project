"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { InboxTextGroup, InboxTicketOption } from "@/lib/inbox";
import ChatComposer, { type ChatSendResult } from "./ChatComposer";
import ChatView from "./ChatView";
import { QUICK_REPLY_MAX_LENGTH, TICKET_TITLE_MAX_LENGTH, type ChatTimelineItem } from "./types";

export interface InboxConversationChatProps {
  organizationId: string;
  organizationName: string;
  /** The admin timeline, built on the server (`inboxChatTimeline`). */
  items: ChatTimelineItem[];
  /** The client's latest texts in no Ticket (pending, answered or archived), if any. */
  group: InboxTextGroup | null;
  /** This client's Tickets, for Add to Ticket. */
  tickets: InboxTicketOption[];
  /** The send button's label, made on the server ("Text (478) …-1234"). */
  sendLabel: string;
  /** Set when there's nobody to text; shown instead of the box. */
  disabledReason: string | null;
}

type PostResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: string };

async function post(url: string, body: unknown): Promise<PostResult> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.ok) return { ok: true, data: data ?? {} };
  const error = typeof data?.error === "string" ? data.error : "Something went wrong. Try again.";
  return { ok: false, error };
}

async function postJson(url: string, body: unknown): Promise<ChatSendResult> {
  const result = await post(url, body);
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

const OFFLINE = "I couldn't reach the server. Check the connection and try again.";

type Panel = "none" | "convert" | "attach";

/** What the last Convert or Add did, kept across the refresh. */
interface Done {
  ticketId: string;
  ticketNumber: number | null;
  message: string;
}

const barButton =
  "min-h-[40px] rounded-lg border px-3 py-1.5 text-sm font-semibold disabled:opacity-50";
const fieldClass =
  "w-full min-w-0 rounded-lg border border-penn-blue bg-oxford-blue px-3 py-2 text-base text-white focus:border-amber-300 focus:outline-none";

/**
 * The admin Inbox's per-client conversation: the shared chat view with the
 * quick reply box (a text to the number that last texted, no Ticket) and,
 * while the client's latest texts are in no Ticket, an action bar: Convert
 * to Ticket, Add to Ticket and (while pending) No reply needed. The page
 * refreshes after each action; there are no live updates.
 */
export default function InboxConversationChat({
  organizationId,
  organizationName,
  items,
  group,
  tickets,
  sendLabel,
  disabledReason,
}: InboxConversationChatProps) {
  const router = useRouter();
  const base = `/api/admin/inbox/${encodeURIComponent(organizationId)}`;
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>("none");
  const [title, setTitle] = useState(group?.defaultTitle ?? "");
  const [ticketId, setTicketId] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  // Blocks a second tap before React re-renders the disabled button.
  const inFlight = useRef(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const retryInFlight = useRef(false);

  async function act(run: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setActionError(null);
    try {
      await run();
    } catch {
      setActionError(OFFLINE);
    } finally {
      inFlight.current = false;
      setBusy(false);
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

  function open(next: Panel) {
    setActionError(null);
    setPanel(next);
    if (next === "convert") setTitle(group?.defaultTitle ?? "");
    if (next === "attach") setTicketId("");
  }

  const dismiss = () =>
    act(async () => {
      if (!group) return;
      const result = await post(`${base}/dismiss`, { pendingGroupId: group.id });
      if (result.ok) router.refresh();
      else setActionError(result.error);
    });

  const convert = () =>
    act(async () => {
      if (!group) return;
      const result = await post(`${base}/convert`, { pendingGroupId: group.id, title: title.trim() });
      if (!result.ok) {
        setActionError(result.error);
        return;
      }
      const number = typeof result.data.ticketNumber === "number" ? result.data.ticketNumber : null;
      setDone({
        ticketId: String(result.data.ticketId),
        ticketNumber: number,
        message: number ? `Converted to Ticket #${number}.` : "These texts are in a Ticket already.",
      });
      setPanel("none");
      router.refresh();
    });

  const attach = () =>
    act(async () => {
      if (!group || !ticketId) return;
      const result = await post(`${base}/attach`, { pendingGroupId: group.id, ticketId });
      if (!result.ok) {
        setActionError(result.error);
        return;
      }
      const chosen = tickets.find((ticket) => ticket.id === result.data.ticketId);
      setDone({
        ticketId: String(result.data.ticketId),
        ticketNumber: chosen?.number ?? null,
        message: `Added to Ticket${chosen ? ` #${chosen.number}` : ""}${
          result.data.reopened ? ", and reopened it" : ""
        }.`,
      });
      setPanel("none");
      router.refresh();
    });

  async function sendReply({ body, requestId }: { body: string; requestId: string }) {
    const result = await postJson(`${base}/reply`, { body, requestId });
    if (result.ok) router.refresh();
    return result;
  }

  const errorLine = actionError ? (
    <p role="alert" className="w-full text-sm text-red-300">
      {actionError}
    </p>
  ) : null;

  let actionBar: React.ReactNode = null;
  if (group && group.textCount > 0) {
    const label = group.pending
      ? group.textCount === 1
        ? "1 pending text"
        : `${group.textCount} pending texts`
      : group.textCount === 1
        ? "1 text in no Ticket"
        : `${group.textCount} texts in no Ticket`;
    actionBar = (
      <div
        className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 ${
          group.pending ? "border-amber-300/40 bg-amber-300/10" : "border-penn-blue bg-oxford-blue/60"
        }`}
      >
        <span className={`text-sm font-medium ${group.pending ? "text-amber-100" : "text-text-secondary"}`}>
          {label}
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => open(panel === "convert" ? "none" : "convert")}
            aria-expanded={panel === "convert"}
            disabled={busy}
            className={`${barButton} border-amber-300/50 text-amber-50 hover:bg-amber-300/15`}
          >
            Convert to Ticket
          </button>
          <button
            type="button"
            onClick={() => open(panel === "attach" ? "none" : "attach")}
            aria-expanded={panel === "attach"}
            disabled={busy}
            className={`${barButton} border-penn-blue text-white hover:bg-penn-blue/40`}
          >
            Add to Ticket
          </button>
          {group.pending ? (
            <button
              type="button"
              onClick={() => void dismiss()}
              disabled={busy}
              className={`${barButton} border-penn-blue text-text-secondary hover:bg-penn-blue/40`}
            >
              No reply needed
            </button>
          ) : null}
        </div>

        {panel === "convert" ? (
          <form
            role="dialog"
            aria-label="Convert to Ticket"
            className="flex w-full flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void convert();
            }}
          >
            <label htmlFor="inbox-convert-title" className="text-sm text-text-secondary">
              Ticket title
            </label>
            <input
              id="inbox-convert-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={TICKET_TITLE_MAX_LENGTH}
              className={fieldClass}
            />
            <p className="text-xs text-text-secondary">
              I&apos;ll triage it and add it to Notion. The client gets no message.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => open("none")}
                className={`${barButton} border-penn-blue text-text-secondary`}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className={`${barButton} border-amber-300 bg-amber-300 text-oxford-blue hover:bg-amber-200`}
              >
                Convert
              </button>
            </div>
            {errorLine}
          </form>
        ) : null}

        {panel === "attach" ? (
          <form
            role="dialog"
            aria-label="Add to Ticket"
            className="flex w-full flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void attach();
            }}
          >
            {tickets.length === 0 ? (
              <p className="text-sm text-text-secondary">This client has no Tickets yet.</p>
            ) : (
              <>
                <label htmlFor="inbox-attach-ticket" className="text-sm text-text-secondary">
                  Ticket
                </label>
                <select
                  id="inbox-attach-ticket"
                  value={ticketId}
                  onChange={(event) => setTicketId(event.target.value)}
                  className={fieldClass}
                >
                  <option value="">Choose a Ticket</option>
                  {tickets.map((ticket) => (
                    <option key={ticket.id} value={ticket.id}>
                      {`#${ticket.number} ${ticket.title} (${ticket.statusLabel})`}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-text-secondary">A Done Ticket reopens.</p>
              </>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => open("none")}
                className={`${barButton} border-penn-blue text-text-secondary`}
              >
                Cancel
              </button>
              {tickets.length > 0 ? (
                <button
                  type="submit"
                  disabled={busy || !ticketId}
                  className={`${barButton} border-amber-300 bg-amber-300 text-oxford-blue hover:bg-amber-200`}
                >
                  Add
                </button>
              ) : null}
            </div>
            {errorLine}
          </form>
        ) : null}

        {panel === "none" ? errorLine : null}
      </div>
    );
  }

  const doneBar = done ? (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-emerald-400/40 bg-emerald-400/10 px-3 py-2"
    >
      <span className="text-sm text-emerald-100">{done.message}</span>
      <Link
        href={`/admin/tickets/${encodeURIComponent(done.ticketId)}`}
        className="ml-auto min-h-[40px] rounded-lg border border-emerald-300/50 px-3 py-2 text-sm font-semibold text-emerald-50 hover:bg-emerald-300/15"
      >
        {done.ticketNumber ? `Open #${done.ticketNumber}` : "Open Ticket"}
      </Link>
    </div>
  ) : null;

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
        retryError || doneBar || actionBar ? (
          <div className="flex flex-col gap-2">
            {retryError ? (
              <p role="alert" className="text-sm text-red-300">
                {retryError}
              </p>
            ) : null}
            {doneBar}
            {actionBar}
          </div>
        ) : null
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
