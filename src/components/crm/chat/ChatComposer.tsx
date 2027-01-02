"use client";

import { useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { ChatComposerMode } from "./types";

/**
 * `notice`: sent, but something to say (e.g. its attachments failed).
 * `newRequest`: the server won't act on this `requestId` again (it was
 * used for another text, or its first send's outcome is unknown), so the
 * next send gets a new one.
 */
export type ChatSendResult =
  | { ok: true; notice?: string | null }
  | { ok: false; error: string; newRequest?: boolean };

/** What a tool above the box (e.g. Draft with AI) may do with the draft. */
export interface ChatComposerToolsApi {
  body: string;
  setBody: (body: string) => void;
  /** Lock the box (read-only, no send) while a tool writes into it. */
  setLocked: (locked: boolean) => void;
  sending: boolean;
}

export interface ChatComposerProps {
  /** The first mode is the default, and the box returns to it after every send. */
  modes: ChatComposerMode[];
  /**
   * Send the draft. `requestId` stays the same while the draft does
   * (retries included), so the server can drop a double-submit; a new one
   * starts after a successful send, when the draft or mode changes after a
   * failed attempt, and after a failure marked `newRequest`. A thrown error
   * (no answer from the server) keeps it, so an unchanged resend can't go
   * out twice. Refresh the page from here once it's sent.
   */
  onSend: (input: { mode: string; body: string; requestId: string; files?: File[] }) => Promise<ChatSendResult>;
  maxLength?: number;
  /** Offer file attachments; `onSend` then gets the chosen `files`. */
  attachments?: boolean;
  /** Under the attach button, e.g. "Up to 5 files, 10 MB each." */
  attachmentHint?: string;
  /** Tools above the box (e.g. Draft with AI). */
  tools?: (api: ChatComposerToolsApi) => ReactNode;
}

/** A v4 UUID, with a fallback for browsers without `crypto.randomUUID`. */
function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The reply box, pinned at the bottom of a `ChatView`. The send button
 * always names where the message goes. With more than one mode, a switch
 * picks it ("Text client" / "Internal note"), and it resets to the first
 * after each send so a note never stays on by accident.
 */
export default function ChatComposer({
  modes,
  onSend,
  maxLength,
  attachments = false,
  attachmentHint,
  tools,
}: ChatComposerProps) {
  const [modeKey, setModeKey] = useState(modes[0]?.key ?? "");
  const [body, setBody] = useState("");
  // The request ID and what was last sent with it (null: not tried yet).
  const request = useRef<{ id: string; tried: { mode: string; body: string } | null } | null>(null);
  request.current ??= { id: newRequestId(), tried: null };
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [locked, setLocked] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  // Blocks a second click before React re-renders the disabled button.
  const inFlight = useRef(false);
  const fieldId = useId();

  const mode = modes.find((entry) => entry.key === modeKey) ?? modes[0];
  if (!mode) return null;
  const note = mode.tone === "note";
  const blocked = Boolean(mode.disabledReason);

  async function send() {
    const text = body.trim();
    if (!text || blocked || locked || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError(null);
    setNotice(null);
    const current = request.current!;
    // An edited draft (or another mode) is a new text: a new request.
    if (current.tried && (current.tried.body !== text || current.tried.mode !== mode.key)) {
      current.id = newRequestId();
    }
    current.tried = { mode: mode.key, body: text };
    try {
      const input = { mode: mode.key, body: text, requestId: current.id };
      const result = await onSend(attachments ? { ...input, files } : input);
      if (result.ok || result.newRequest) request.current = { id: newRequestId(), tried: null };
      if (result.ok) {
        setBody("");
        setModeKey(modes[0].key);
        setFiles([]);
        if (fileInput.current) fileInput.current.value = "";
        setNotice(result.notice ?? null);
      } else {
        setError(result.error);
      }
    } catch {
      // The request may have reached the server: its outcome is unknown.
      // The ID is kept, so sending the same text again can't send it twice.
      setError(
        "I couldn't reach the server, so I can't tell whether this went out. Check the connection and send it again: the same text won't send it twice.",
      );
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void send();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter that confirms an IME composition isn't a send.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-2">
      {modes.length > 1 ? (
        <div role="radiogroup" aria-label="Send as" className="flex gap-1 rounded-lg bg-black/20 p-1">
          {modes.map((entry) => (
            <label
              key={entry.key}
              className={`flex-1 cursor-pointer rounded-md px-3 py-1.5 text-center text-sm font-medium transition ${
                entry.key === mode.key
                  ? entry.tone === "note"
                    ? "bg-amber-400/20 text-amber-100"
                    : "bg-blue-ncs/25 text-white"
                  : "text-text-secondary hover:text-white"
              }`}
            >
              <input
                type="radio"
                name={`${fieldId}-mode`}
                value={entry.key}
                checked={entry.key === mode.key}
                onChange={() => setModeKey(entry.key)}
                className="sr-only"
              />
              {entry.label}
            </label>
          ))}
        </div>
      ) : null}

      {tools ? tools({ body, setBody, setLocked, sending }) : null}

      {blocked ? (
        <p className="rounded-lg border border-penn-blue px-3 py-2 text-sm text-text-secondary">{mode.disabledReason}</p>
      ) : null}

      <div className="flex items-end gap-2">
        <label htmlFor={fieldId} className="sr-only">
          {mode.label}
        </label>
        <textarea
          id={fieldId}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={onKeyDown}
          // Frozen while sending: a success clears the box, so nothing typed meanwhile may be in it.
          readOnly={locked || sending}
          rows={2}
          maxLength={maxLength}
          placeholder={mode.placeholder ?? "Write a message"}
          disabled={blocked}
          className={`min-h-[44px] min-w-0 flex-1 resize-y rounded-xl border px-3 py-2 text-base leading-6 text-text-primary outline-none placeholder:text-text-secondary/70 focus:border-blue-ncs disabled:opacity-60 ${
            note ? "border-amber-400/50 bg-amber-400/10" : "border-penn-blue bg-rich-black"
          }`}
        />
        <button
          type="submit"
          disabled={sending || blocked || locked || !body.trim()}
          className={`min-h-[44px] max-w-[45%] shrink-0 rounded-xl px-4 py-2 text-sm font-semibold transition disabled:opacity-50 ${
            note ? "bg-amber-400 text-rich-black hover:bg-amber-300" : "bg-blue-ncs text-white hover:bg-blue-ncs/90"
          }`}
        >
          {mode.sendLabel}
        </button>
      </div>

      {attachments && !blocked ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <input
            ref={fileInput}
            id={`${fieldId}-files`}
            type="file"
            name="attachments"
            multiple
            aria-label="Attach files"
            disabled={sending}
            onChange={(event) => setFiles(Array.from(event.target.files ?? []))}
            className="sr-only"
          />
          <label
            htmlFor={`${fieldId}-files`}
            className="inline-flex min-h-[40px] cursor-pointer items-center gap-1.5 rounded-lg border border-penn-blue px-3 py-1.5 text-sm font-medium text-text-secondary hover:text-white"
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4">
              <path d="M21 12.5 12.5 21a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8l8.3-8.3" />
            </svg>
            Attach
          </label>
          {files.length > 0 ? (
            <ul className="flex min-w-0 flex-wrap gap-2">
              {files.map((file, index) => (
                <li
                  key={`${file.name}-${index}`}
                  className="chat-bubble-body max-w-full rounded-full border border-penn-blue px-2.5 py-0.5 text-xs text-text-primary"
                >
                  {file.name}
                </li>
              ))}
            </ul>
          ) : attachmentHint ? (
            <span className="text-xs text-text-secondary">{attachmentHint}</span>
          ) : null}
        </div>
      ) : null}

      {attachments && !blocked && files.length > 0 && mode.attachmentWarning ? (
        <p role="status" className="rounded-lg border border-amber-400/50 bg-amber-400/10 px-3 py-2 text-sm leading-6 text-amber-100">
          {mode.attachmentWarning}
        </p>
      ) : null}

      {notice ? (
        <p role="status" className="text-sm text-amber-200">
          {notice}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-red-300">
          {error}
        </p>
      ) : null}
    </form>
  );
}
