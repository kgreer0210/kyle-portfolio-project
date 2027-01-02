"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  formatFileSize,
  maxTicketAttachmentBytes,
  maxTicketAttachmentsPerSubmission,
  validateAttachmentSelection,
} from "@/lib/crm";
import { readTextStream } from "@/lib/readTextStream";
import { useBodyScrollLock } from "@/lib/useBodyScrollLock";
import ChatComposer, { type ChatComposerToolsApi, type ChatSendResult } from "./ChatComposer";
import ChatView from "./ChatView";
import type { ChatTimelineItem } from "./types";

/** Where a public reply goes, made on the server (`ticketReplyDestination`). */
export interface TicketReplyDestination {
  /** The switch's label: "Text client", "Reply to client" or "Reply". */
  label: string;
  /** The send button's: "Text (478) …-1234", "Email client" or "Save reply". */
  sendLabel: string;
  /** Shown above the reply box (the Logged-ticket notice). */
  notice: string | null;
  /** Where to answer the client texts a Logged ticket holds. */
  inboxHref?: string;
  /** Shown when files attached to a public reply can't be opened by its recipient. */
  attachmentWarning?: string;
}

export interface TicketChatProps {
  ticketId: string;
  /** The Ticket's client: Try again goes through its conversation. */
  organizationId: string;
  /** The header's title block (number, title, client, badges). */
  heading: ReactNode;
  /** The admin timeline, built on the server (`ticketChatTimeline`). */
  items: ChatTimelineItem[];
  destination: TicketReplyDestination;
  /** Status, priority, category, cost and the rest: a sheet on narrow screens, the right column on wide ones. */
  details: ReactNode;
}

/** The longest Ticket reply the messages route accepts. */
const REPLY_MAX_LENGTH = 5000;

const OFFLINE = "Not sent: I couldn't reach the server. Check the connection and try again.";

/**
 * The admin Ticket page: the shared chat view with that Ticket's messages,
 * a reply box that switches between a public reply (named by where it
 * goes) and an internal note and resets to the reply after every send, AI
 * drafting and attachments, and the Ticket's details as a sheet (narrow)
 * or a right column (wide). The page refreshes after each send.
 */
export default function TicketChat({
  ticketId,
  organizationId,
  heading,
  items,
  destination,
  details,
}: TicketChatProps) {
  const router = useRouter();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const retryInFlight = useRef(false);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const detailsSheet = useRef<HTMLElement>(null);
  const titleId = useId();

  useBodyScrollLock(detailsOpen);

  useEffect(() => {
    if (!detailsOpen) return;
    closeButton.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeDetails();
      if (event.key === "Tab") keepFocusInDetails(event);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [detailsOpen]);

  // At xl the sheet is the static right column: crossing the breakpoint
  // while it is open closes it, so the scroll lock and the focus trap don't
  // outlive the sheet. (80rem is Tailwind's xl, as in globals.css; the
  // Details button is hidden at xl, so the sheet only opens below it.)
  useEffect(() => {
    if (!detailsOpen || typeof window.matchMedia !== "function") return;
    const wide = window.matchMedia("(min-width: 80rem)");
    const onChange = (event: { matches: boolean }) => {
      if (event.matches) setDetailsOpen(false);
    };
    wide.addEventListener("change", onChange);
    return () => wide.removeEventListener("change", onChange);
  }, [detailsOpen]);

  /** `aria-modal` doesn't hold focus: Tab wraps inside the open sheet. */
  function keepFocusInDetails(event: KeyboardEvent) {
    const sheet = detailsSheet.current;
    if (!sheet) return;
    const focusable = Array.from(
      sheet.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
      ),
    );
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    const active = document.activeElement;
    if (!sheet.contains(active)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function closeDetails() {
    setDetailsOpen(false);
    detailsButton.current?.focus();
  }

  async function send({
    mode,
    body,
    files = [],
  }: {
    mode: string;
    body: string;
    files?: File[];
  }): Promise<ChatSendResult> {
    const fileError = validateAttachmentSelection(files);
    if (fileError) return { ok: false, error: fileError };

    const form = new FormData();
    form.set("body", body);
    form.set("visibility", mode === "note" ? "internal" : "public");
    for (const file of files) form.append("attachments", file);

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
    if (!response.ok) return { ok: false, error: payload?.error || "Unable to send reply." };
    router.refresh();
    return { ok: true, notice: payload?.attachmentError ?? null };
  }

  /**
   * Try again on a reply that wasn't delivered, then a refresh: a text
   * Twilio couldn't deliver goes out as a new text; a reply that never left
   * is delivered again.
   */
  async function retry(id: string) {
    if (retryInFlight.current) return;
    retryInFlight.current = true;
    setRetryError(null);
    const retryReply = items.some((item) => item.id === id && item.kind === "kyle_message" && item.delivery?.retryReply);
    try {
      const response = await fetch(
        retryReply
          ? `/api/admin/tickets/${encodeURIComponent(ticketId)}/retry-delivery`
          : `/api/admin/inbox/${encodeURIComponent(organizationId)}/retry`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(retryReply ? { messageId: id } : { conversationMessageId: id }),
        },
      );
      if (response.ok) {
        router.refresh();
      } else {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        setRetryError(payload?.error ?? "Something went wrong. Try again.");
        // A refused or failed retry may still have changed the reply's state.
        if (retryReply) router.refresh();
      }
    } catch {
      setRetryError("I couldn't reach the server. Check the connection and try again.");
    } finally {
      retryInFlight.current = false;
    }
  }

  const notices =
    destination.notice || retryError ? (
      <div className="flex flex-col gap-2">
        {retryError ? (
          <p role="alert" className="text-sm text-red-300">
            {retryError}
          </p>
        ) : null}
        {destination.notice ? (
          <p className="rounded-lg border border-penn-blue px-3 py-2 text-sm leading-6 text-text-secondary">
            {destination.notice}
            {destination.inboxHref ? (
              <>
                {" "}To answer the client&apos;s texts here, use their{" "}
                <Link href={destination.inboxHref} className="font-semibold text-blue-ncs underline hover:text-white">
                  Inbox conversation
                </Link>
                .
              </>
            ) : null}
          </p>
        ) : null}
      </div>
    ) : null;

  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0">
        <ChatView
          mode="admin"
          items={items}
          bottomGap="1.5rem"
          emptyLabel="No messages yet."
          onRetry={(id) => void retry(id)}
          header={
            <div className="flex min-w-0 items-start gap-3">
              <div className="min-w-0 flex-1">{heading}</div>
              <button
                ref={detailsButton}
                type="button"
                onClick={() => setDetailsOpen(true)}
                aria-expanded={detailsOpen}
                aria-controls={titleId}
                className="min-h-[40px] shrink-0 rounded-lg border border-penn-blue px-3 py-1.5 text-sm font-semibold text-white hover:bg-penn-blue/40 xl:hidden"
              >
                Details
              </button>
            </div>
          }
          actionBar={notices}
          composer={
            <ChatComposer
              modes={[
                {
                  key: "public",
                  label: destination.label,
                  sendLabel: destination.sendLabel,
                  placeholder: "Write a reply",
                  attachmentWarning: destination.attachmentWarning,
                },
                {
                  key: "note",
                  label: "Internal note",
                  sendLabel: "Save note",
                  tone: "note",
                  placeholder: "Only you see this",
                },
              ]}
              onSend={send}
              maxLength={REPLY_MAX_LENGTH}
              attachments
              attachmentHint={`Up to ${maxTicketAttachmentsPerSubmission} files, ${formatFileSize(maxTicketAttachmentBytes)} each.`}
              tools={(api) => <AiDraft ticketId={ticketId} api={api} />}
            />
          }
        />
      </div>

      {detailsOpen ? (
        <button
          type="button"
          aria-label="Close details"
          tabIndex={-1}
          onClick={closeDetails}
          className="fixed inset-0 z-40 bg-black/60 xl:hidden"
        />
      ) : null}

      {/* One element: a bottom sheet below xl when open, the right column at xl and up. */}
      <aside
        ref={detailsSheet}
        id={titleId}
        data-testid="ticket-details"
        role={detailsOpen ? "dialog" : undefined}
        aria-modal={detailsOpen ? true : undefined}
        aria-label={detailsOpen ? "Ticket details" : undefined}
        className={`min-w-0 text-base ${
          detailsOpen
            ? "ticket-details-sheet chat-safe-bottom fixed inset-x-0 bottom-0 z-50 overflow-y-auto overscroll-contain rounded-t-2xl border-t border-penn-blue bg-rich-black px-4 pt-4"
            : "hidden"
        } xl:static xl:z-auto xl:block xl:overflow-visible xl:rounded-none xl:border-0 xl:bg-transparent xl:p-0`}
      >
        {detailsOpen ? (
          <div className="mb-3 flex items-center justify-between xl:hidden">
            <h2 className="text-lg font-semibold text-white">Details</h2>
            <button
              ref={closeButton}
              type="button"
              onClick={closeDetails}
              className="min-h-[40px] rounded-lg border border-penn-blue px-3 py-1.5 text-sm font-semibold text-white"
            >
              Close
            </button>
          </div>
        ) : null}
        <div className="space-y-5">{details}</div>
      </aside>
    </div>
  );
}

/** Draft with AI: streams a draft reply into the box, from the thread and my steer. */
function AiDraft({ ticketId, api }: { ticketId: string; api: ChatComposerToolsApi }) {
  const [instructions, setInstructions] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fieldId = useId();

  useEffect(() => () => abortRef.current?.abort(), []);

  async function draft() {
    if (api.body.trim() && !window.confirm("Replace the current message with an AI draft?")) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setDrafting(true);
    api.setLocked(true);
    api.setBody("");
    try {
      const response = await fetch(`/api/admin/tickets/${encodeURIComponent(ticketId)}/draft-reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instructions: instructions.trim() || null }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || "Couldn't draft a reply.");
      }
      const text = await readTextStream(response, api.setBody);
      api.setBody(text.trim());
      setInstructions("");
    } catch (draftError) {
      if (controller.signal.aborted) return;
      setError(draftError instanceof Error ? draftError.message : "Couldn't draft a reply.");
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setDrafting(false);
        api.setLocked(false);
      }
    }
  }

  return (
    <details className="rounded-lg border border-penn-blue px-3 py-2">
      <summary className="cursor-pointer text-sm font-medium text-blue-ncs">Draft with AI</summary>
      <div className="mt-2 space-y-2">
        <label htmlFor={fieldId} className="text-sm text-text-secondary">
          Instructions for the draft
        </label>
        <input
          id={fieldId}
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          maxLength={1000}
          placeholder="Optional steer, e.g. “fixed and deployed, ask them to confirm”"
          className="w-full min-w-0 rounded-lg border border-penn-blue bg-rich-black px-3 py-2 text-base text-text-primary"
        />
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void draft()}
            disabled={drafting || api.sending}
            className="min-h-[40px] rounded-lg border border-penn-blue px-3 py-1.5 text-sm font-semibold text-text-primary hover:border-blue-ncs disabled:opacity-60"
          >
            {drafting ? "Drafting..." : "Draft reply"}
          </button>
          <p className="text-xs text-text-secondary">
            Uses the thread, internal notes, and project scope. Review before sending.
          </p>
        </div>
        {error ? (
          <p role="alert" className="text-sm text-red-300">
            {error}
          </p>
        ) : null}
      </div>
    </details>
  );
}
