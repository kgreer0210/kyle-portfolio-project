"use client";

import { useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import {
  ADMIN_ONLY_CHAT_KINDS,
  type ChatAttachment,
  type ChatChannel,
  type ChatDelivery,
  type ChatMessageItem,
  type ChatMode,
  type ChatTimelineItem,
} from "./types";

/**
 * The shared text-message-style chat view (spec #184): a server-built
 * timeline in `admin` or `client` mode, oldest first with the newest at the
 * bottom (scrolled into view on open), day separators, and slots for an
 * action bar and the reply box pinned at the bottom.
 *
 * Mobile and Safari: the full-height layout and the bottom safe area are
 * plain CSS fallbacks in globals.css (`.chat-view-height`,
 * `.chat-safe-bottom`); bubbles wrap any long word (`.chat-bubble-body`).
 * No layout relies on `:has()`.
 */
export interface ChatViewProps {
  mode: ChatMode;
  items: ChatTimelineItem[];
  /** Above the timeline (the client's name, a Details button). */
  header?: ReactNode;
  /** Above the reply box (e.g. the pending texts' actions). */
  actionBar?: ReactNode;
  /** The reply box (usually a `ChatComposer`). */
  composer?: ReactNode;
  /** Shown when there are no items. */
  emptyLabel?: string;
  /**
   * Fill the viewport's height below wherever the view starts (measured in
   * the browser), leaving `bottomGap` (a CSS length) below it. False lets
   * the page size it.
   */
  fullHeight?: boolean;
  bottomGap?: string;
  /** Admin only: Try again on an undelivered text (#189). */
  onRetry?: (itemId: string) => void;
}

const channelLabels: Record<ChatChannel, string> = {
  text: "Text",
  portal: "Portal",
  email: "Email",
  logged: "Logged",
};

const deliveryLabels: Record<ChatDelivery["state"], string> = {
  sending: "Sending",
  sent: "Sent",
  delivered: "Delivered",
  not_delivered: "Not delivered",
  email_fallback: "Sent by email instead",
  unknown: "Status unknown",
};

/** In client mode, drop anything admin-only (the server never sends it; this is the second guard). */
function visibleItems(mode: ChatMode, items: ChatTimelineItem[]): ChatTimelineItem[] {
  if (mode === "admin") return items;
  return items
    .filter((item) => !ADMIN_ONLY_CHAT_KINDS.includes(item.kind))
    .map((item) =>
      item.kind === "client_message" || item.kind === "kyle_message"
        ? { ...item, delivery: null, ticket: null, pending: false }
        : item,
    );
}

/** Items grouped under their day separators, in the server's order. */
function byDay(items: ChatTimelineItem[]) {
  const days: Array<{ key: string; label: string; items: ChatTimelineItem[] }> = [];
  for (const item of items) {
    const last = days.at(-1);
    if (last && last.key === item.dayKey) last.items.push(item);
    else days.push({ key: item.dayKey, label: item.dayLabel, items: [item] });
  }
  return days;
}

export default function ChatView({
  mode,
  items,
  header,
  actionBar,
  composer,
  emptyLabel = "No messages yet.",
  fullHeight = true,
  bottomGap = "0px",
  onRetry,
}: ChatViewProps) {
  const sectionRef = useRef<HTMLElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const shown = visibleItems(mode, items);
  const lastId = shown.at(-1)?.id ?? null;

  // Newest at the bottom, in view on open and after a refresh adds one.
  // Set in JS on the log itself (not scrollIntoView, which also scrolls the
  // page and can push the reply box off a phone's screen), again on the
  // next frame in case layout wasn't done. No reliance on CSS scroll
  // anchoring.
  useEffect(() => {
    const toBottom = () => {
      const log = logRef.current;
      if (log) log.scrollTop = log.scrollHeight;
    };
    toBottom();
    if (typeof requestAnimationFrame !== "function") return;
    const frame = requestAnimationFrame(toBottom);
    return () => cancelAnimationFrame(frame);
  }, [lastId]);

  // Full height: the CSS (.chat-view-height) subtracts --chat-top, the
  // space above the view plus `bottomGap`, measured here. Where the browser
  // has a visual viewport (iOS Safari's on-screen keyboard shrinks it but
  // not the layout viewport, so vh/svh/dvh all stay too tall), the height
  // is what is visible below the view's top instead, both measured in the
  // layout viewport's space: its visible bottom (offsetTop + height) minus
  // the view's on-screen top (0 once scrolled above it), so the reply box
  // stays above the keyboard. The CSS min-height is clamped to that, or it
  // would push the box under the keyboard. Measured again when the page or
  // the visual viewport scrolls or resizes. Without it the CSS chain alone
  // applies.
  useEffect(() => {
    const section = sectionRef.current;
    if (!fullHeight || !section) return;
    const viewport = typeof window.visualViewport === "object" ? window.visualViewport : null;
    const measure = () => {
      const rectTop = section.getBoundingClientRect().top;
      const top = Math.max(0, rectTop + window.scrollY);
      section.style.setProperty("--chat-top", `calc(${Math.round(top)}px + ${bottomGap})`);
      if (viewport) {
        const available = Math.round(viewport.offsetTop + viewport.height - Math.max(0, rectTop));
        const height = `calc(${Math.max(0, available)}px - ${bottomGap})`;
        section.style.height = height;
        section.style.minHeight = `min(22rem, ${height})`;
      }
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, { passive: true });
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure);
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
      section.style.removeProperty("height");
      section.style.removeProperty("min-height");
    };
  }, [fullHeight, bottomGap]);

  return (
    <section
      ref={sectionRef}
      className={`chat-view flex min-h-0 flex-col overflow-hidden rounded-xl border border-penn-blue bg-rich-black ${fullHeight ? "chat-view-height" : ""}`}
    >
      {header ? <div className="shrink-0 border-b border-penn-blue px-4 py-3">{header}</div> : null}

      <div
        ref={logRef}
        role="log"
        aria-label="Conversation"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-4 sm:px-5"
      >
        {shown.length === 0 ? (
          <p className="py-10 text-center text-sm text-text-secondary">{emptyLabel}</p>
        ) : (
          byDay(shown).map((day) => (
            <div key={day.key}>
              <div data-chat-day={day.label} className="my-4 flex items-center gap-3" role="separator" aria-label={day.label}>
                <span className="h-px flex-1 bg-penn-blue" />
                <span className="text-xs font-medium text-text-secondary">{day.label}</span>
                <span className="h-px flex-1 bg-penn-blue" />
              </div>
              <ol className="space-y-3">
                {day.items.map((item) => (
                  <ChatItem key={item.id} item={item} mode={mode} onRetry={onRetry} />
                ))}
              </ol>
            </div>
          ))
        )}
      </div>

      {actionBar || composer ? (
        <div className="chat-safe-bottom max-h-[70%] shrink-0 overflow-y-auto overscroll-contain border-t border-penn-blue bg-oxford-blue/40 px-3 pt-3 sm:px-4">
          {actionBar ? <div className="mb-3">{actionBar}</div> : null}
          {composer}
        </div>
      ) : null}
    </section>
  );
}

function ChatItem({
  item,
  mode,
  onRetry,
}: {
  item: ChatTimelineItem;
  mode: ChatMode;
  onRetry?: (itemId: string) => void;
}) {
  switch (item.kind) {
    case "client_message":
    case "kyle_message":
      return <MessageBubble item={item} mode={mode} onRetry={onRetry} />;
    case "internal_note":
      return (
        <li data-chat-item={item.id} data-side="center" data-private="note" className="flex justify-center">
          <div className="w-full max-w-[92%] rounded-xl border border-amber-400/50 bg-amber-400/10 px-4 py-3 text-center sm:max-w-[75%]">
            <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-xs font-semibold text-amber-200">
              <LockIcon />
              <span>Internal note</span>
              <span aria-hidden="true">·</span>
              <span>Only you see this</span>
            </p>
            <p className="chat-bubble-body mt-1.5 whitespace-pre-wrap text-left text-base leading-6 text-text-primary">
              {item.body}
            </p>
            <Attachments attachments={item.attachments} />
            <p className="mt-1.5 text-xs text-amber-200/70">
              {item.authorLabel ? `${item.authorLabel} · ` : null}
              <time dateTime={item.at}>{item.timeLabel}</time>
            </p>
          </div>
        </li>
      );
    case "triage_summary":
      return (
        <li data-chat-item={item.id} data-side="center" data-private="triage" className="flex justify-center">
          <details className="w-full max-w-[92%] rounded-xl border border-amber-400/30 bg-oxford-blue/60 px-4 py-3 sm:max-w-[75%]">
            <summary className="cursor-pointer list-item text-xs text-amber-200">
              <span className="inline-flex flex-wrap items-center gap-x-1.5 align-middle font-semibold">
                <LockIcon />
                <span>AI triage</span>
                <span aria-hidden="true">·</span>
                <span>Only you see this</span>
                <span aria-hidden="true">·</span>
                <time dateTime={item.at} className="font-normal text-amber-200/70">
                  {item.timeLabel}
                </time>
              </span>
              <span className="chat-bubble-body mt-1.5 block text-sm leading-6 text-text-primary">{item.summary}</span>
              {item.flags.length > 0 ? (
                <span className="mt-2 flex flex-wrap gap-2">
                  {item.flags.map((flag) => (
                    <span key={flag} className="rounded-full bg-amber-400/15 px-2 py-0.5 text-xs text-amber-200">
                      {flag}
                    </span>
                  ))}
                </span>
              ) : null}
            </summary>
            {item.detail ? (
              <p className="chat-bubble-body mt-3 whitespace-pre-wrap border-t border-penn-blue pt-3 text-sm leading-6 text-text-primary">
                {item.detail}
              </p>
            ) : null}
          </details>
        </li>
      );
    case "system_event":
      return (
        <li data-chat-item={item.id} data-side="center" className="flex justify-center">
          <p className="chat-bubble-body max-w-[90%] text-center text-xs text-text-secondary">
            {item.body} · {item.timeLabel}
          </p>
        </li>
      );
  }
}

function MessageBubble({
  item,
  mode,
  onRetry,
}: {
  item: ChatMessageItem;
  mode: ChatMode;
  onRetry?: (itemId: string) => void;
}) {
  // Admin: Kyle's own messages on the right. Client: the client's own.
  const own = mode === "admin" ? item.kind === "kyle_message" : item.kind === "client_message";
  const side = own ? "end" : "start";
  const pending = mode === "admin" && item.pending === true;
  const delivery = mode === "admin" ? item.delivery : null;
  const ticket = mode === "admin" ? item.ticket : null;

  return (
    <li
      data-chat-item={item.id}
      data-side={side}
      data-pending={pending ? "true" : undefined}
      className={`flex ${own ? "justify-end" : "justify-start"}`}
    >
      <div
        className={`min-w-0 max-w-[85%] rounded-2xl px-4 py-2.5 sm:max-w-[70%] ${
          own
            ? "rounded-br-md bg-blue-ncs text-white"
            : "rounded-bl-md border border-penn-blue bg-oxford-blue text-text-primary"
        } ${pending ? "ring-2 ring-amber-300/80" : ""}`}
      >
        {item.authorLabel ? (
          <p className={`mb-0.5 text-xs font-semibold ${own ? "text-white/80" : "text-text-secondary"}`}>
            {item.authorLabel}
          </p>
        ) : null}
        <p className="chat-bubble-body whitespace-pre-wrap text-base leading-6">{item.body}</p>
        <Attachments attachments={item.attachments} />
        <div
          className={`mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs ${own ? "text-white/75" : "text-text-secondary"}`}
        >
          <span className="rounded bg-black/20 px-1.5 py-px font-medium">{channelLabels[item.channel]}</span>
          <time dateTime={item.at}>{item.timeLabel}</time>
          {ticket ? (
            <Link
              href={ticket.href}
              className="rounded-full border border-current px-2 py-px font-semibold hover:bg-white/10"
            >
              #{ticket.number}
            </Link>
          ) : null}
          {pending ? (
            <span className="rounded-full bg-amber-300/20 px-2 py-px font-semibold text-amber-100">Pending</span>
          ) : null}
          {delivery ? (
            <span className={delivery.state === "not_delivered" ? "font-semibold text-red-300" : undefined}>
              {deliveryLabels[delivery.state]}
              {delivery.detail ? ` · ${delivery.detail}` : null}
            </span>
          ) : null}
          {delivery?.retryable && onRetry ? (
            <button
              type="button"
              onClick={() => onRetry(delivery.retryId ?? item.id)}
              className="rounded-full border border-current px-2 py-px font-semibold hover:bg-white/10"
            >
              Try again
            </button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

function LockIcon() {
  return (
    <svg
      data-testid="lock-icon"
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      className="h-3.5 w-3.5 shrink-0"
    >
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

function Attachments({ attachments }: { attachments: ChatAttachment[] }) {
  if (attachments.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-wrap gap-2">
      {attachments.map((attachment) => {
        const label = attachment.sizeLabel ? `${attachment.fileName} (${attachment.sizeLabel})` : attachment.fileName;
        return (
          <li key={attachment.id} className="min-w-0 max-w-full">
            {attachment.href ? (
              <a
                href={attachment.href}
                target="_blank"
                rel="noreferrer"
                className="chat-bubble-body inline-block max-w-full rounded-full border border-current/40 px-3 py-1 text-sm underline-offset-2 hover:underline"
              >
                {label}
              </a>
            ) : (
              <span className="chat-bubble-body inline-block max-w-full rounded-full border border-current/30 px-3 py-1 text-sm opacity-60">
                {attachment.fileName} (unavailable)
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
