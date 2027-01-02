"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { InboxTextGroup, InboxTicketOption } from "@/lib/inbox";
import type { SeenTexts } from "@/lib/ticketDesk/ports";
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
  /** Older groups still in no Ticket, newest first: each can be converted or added later. */
  earlierGroups?: InboxTextGroup[];
  /** This client's Tickets, for Add to Ticket. */
  tickets: InboxTicketOption[];
  /** The send button's label, made on the server ("Text (478) …-1234"). */
  sendLabel: string;
  /**
   * The number the send button names (E.164). The reply carries it, so if
   * another number texted since the page loaded nothing is sent.
   */
  replyNumber: string | null;
  /**
   * The client texts this page shows. Every action carries it, so a text
   * that arrived since stays pending (or the action is refused).
   */
  seen?: SeenTexts | null;
  /** Set when there's nobody to text; shown instead of the box. */
  disabledReason: string | null;
}

type PostResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; reason?: string };

async function post(url: string, body: unknown): Promise<PostResult> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.ok) return { ok: true, data: data ?? {} };
  const error = typeof data?.error === "string" ? data.error : "Something went wrong. Try again.";
  return typeof data?.reason === "string" ? { ok: false, error, reason: data.reason } : { ok: false, error };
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
const textsLabel = (count: number, kind = "") => `${count} ${kind}${count === 1 ? "text" : "texts"}`;
/** Some of the group's texts were answered or archived while others are still pending. */
const partlyPending = (group: InboxTextGroup) => group.pending && group.pendingCount < group.textCount;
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
  earlierGroups = [],
  tickets,
  sendLabel,
  replyNumber,
  seen,
  disabledReason,
}: InboxConversationChatProps) {
  const router = useRouter();
  const base = `/api/admin/inbox/${encodeURIComponent(organizationId)}`;
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>("none");
  // The group the open panel acts on: the latest, or an earlier one.
  const [target, setTarget] = useState<InboxTextGroup | null>(null);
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

  /** Show why an action failed; an out-of-date page refreshes to show the latest texts. */
  function refuse(result: { error: string; reason?: string }) {
    setActionError(result.error);
    if (result.reason === "stale_view") router.refresh();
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

  function open(next: Panel, forGroup: InboxTextGroup | null = group) {
    setActionError(null);
    setPanel(next);
    setTarget(next === "none" ? null : forGroup);
    if (next === "convert") setTitle(forGroup?.defaultTitle ?? "");
    if (next === "attach") setTicketId("");
  }

  /** Toggle a panel for one group: a second tap on the same button closes it. */
  function toggle(next: Exclude<Panel, "none">, forGroup: InboxTextGroup) {
    open(panel === next && target?.id === forGroup.id ? "none" : next, forGroup);
  }

  const dismiss = () =>
    act(async () => {
      if (!group) return;
      const result = await post(`${base}/dismiss`, { pendingGroupId: group.id, seen });
      if (result.ok) router.refresh();
      else refuse(result);
    });

  const convert = () =>
    act(async () => {
      if (!target) return;
      const result = await post(`${base}/convert`, { pendingGroupId: target.id, title: title.trim(), seen });
      if (!result.ok) {
        refuse(result);
        return;
      }
      const number = typeof result.data.ticketNumber === "number" ? result.data.ticketNumber : null;
      setDone({
        ticketId: String(result.data.ticketId),
        ticketNumber: number,
        message: number ? `Converted to Ticket #${number}.` : "These texts are in a Ticket already.",
      });
      open("none");
      router.refresh();
    });

  const attach = () =>
    act(async () => {
      if (!target || !ticketId) return;
      const result = await post(`${base}/attach`, { pendingGroupId: target.id, ticketId, seen });
      if (!result.ok) {
        refuse(result);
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
      open("none");
      router.refresh();
    });

  async function sendReply({ body, requestId }: { body: string; requestId: string }) {
    const result = await post(`${base}/reply`, { body, requestId, expectedTo: replyNumber, seen });
    if (result.ok) {
      router.refresh();
      return { ok: true } as const;
    }
    // Another number texted or the page is out of date: refresh; the draft stays.
    if (result.reason === "number_changed" || result.reason === "stale_view") router.refresh();
    // The server won't act on this request ID again: a resend needs a new one.
    const newRequest = result.reason === "conflict" || result.reason === "unknown";
    return { ok: false, error: result.error, newRequest } as const;
  }

  const errorLine = actionError ? (
    <p role="alert" className="w-full text-sm text-red-300">
      {actionError}
    </p>
  ) : null;

  // Read from the latest props: a refresh can add texts while a panel is open.
  const panelGroup = [group, ...earlierGroups].find((entry) => entry && entry.id === target?.id) ?? target;
  const wholeGroupLine =
    panelGroup && partlyPending(panelGroup) ? (
      <p className="text-xs text-text-secondary">
        {`All ${panelGroup.textCount} texts in this group go into the Ticket, including those no longer pending.`}
      </p>
    ) : null;

  const panelForms = (
    <>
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
            {wholeGroupLine}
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
                {wholeGroupLine}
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

    </>
  );

  let actionBar: React.ReactNode = null;
  if (group && group.textCount > 0) {
    const inNoTicket = `${textsLabel(group.textCount)} in no Ticket`;
    const label = !group.pending
      ? inNoTicket
      : partlyPending(group)
        ? `${textsLabel(group.pendingCount, "pending ")} · ${inNoTicket}`
        : textsLabel(group.textCount, "pending ");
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
            onClick={() => toggle("convert", group)}
            aria-expanded={panel === "convert" && target?.id === group.id}
            disabled={busy}
            className={`${barButton} border-amber-300/50 text-amber-50 hover:bg-amber-300/15`}
          >
            Convert to Ticket
          </button>
          <button
            type="button"
            onClick={() => toggle("attach", group)}
            aria-expanded={panel === "attach" && target?.id === group.id}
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

        {target?.id === group.id ? panelForms : null}

        {panel === "none" ? errorLine : null}
      </div>
    );
  }

  // Older groups still in no Ticket (spec #184: converted or added later).
  const earlierBar =
    earlierGroups.length > 0 ? (
      <details className="rounded-lg border border-penn-blue bg-oxford-blue/60 px-3 py-2">
        <summary className="cursor-pointer text-sm font-medium text-text-secondary">
          {`Earlier texts in no Ticket (${earlierGroups.length})`}
        </summary>
        <ul className="mt-2 flex flex-col gap-2">
          {earlierGroups.map((earlier) => (
            <li key={earlier.id} className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="chat-bubble-body min-w-0 flex-1 text-sm text-text-primary">
                {`“${earlier.defaultTitle}” · ${earlier.textCount === 1 ? "1 text" : `${earlier.textCount} texts`}`}
              </span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => toggle("convert", earlier)}
                  aria-expanded={panel === "convert" && target?.id === earlier.id}
                  aria-label={`Convert to Ticket: ${earlier.defaultTitle}`}
                  disabled={busy}
                  className={`${barButton} border-amber-300/50 text-amber-50 hover:bg-amber-300/15`}
                >
                  Convert
                </button>
                <button
                  type="button"
                  onClick={() => toggle("attach", earlier)}
                  aria-expanded={panel === "attach" && target?.id === earlier.id}
                  aria-label={`Add to Ticket: ${earlier.defaultTitle}`}
                  disabled={busy}
                  className={`${barButton} border-penn-blue text-white hover:bg-penn-blue/40`}
                >
                  Add to Ticket
                </button>
              </div>
              {target?.id === earlier.id ? panelForms : null}
            </li>
          ))}
        </ul>
      </details>
    ) : null;

  // A refresh can remove the group an error belonged to; keep the error in view.
  const shownGroups = [...(actionBar && group ? [group] : []), ...earlierGroups];
  const orphanedError =
    actionError && (panel === "none" ? !actionBar : !shownGroups.some((entry) => entry.id === target?.id))
      ? errorLine
      : null;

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
        retryError || orphanedError || doneBar || actionBar || earlierBar ? (
          <div className="flex flex-col gap-2">
            {retryError ? (
              <p role="alert" className="text-sm text-red-300">
                {retryError}
              </p>
            ) : null}
            {orphanedError}
            {doneBar}
            {actionBar}
            {earlierBar}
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
