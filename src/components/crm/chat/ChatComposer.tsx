"use client";

import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { ChatComposerMode } from "./types";

export type ChatSendResult = { ok: true } | { ok: false; error: string };

export interface ChatComposerProps {
  /** The first mode is the default, and the box returns to it after every send. */
  modes: ChatComposerMode[];
  /**
   * Send the draft. `requestId` stays the same for one draft (retries
   * included), so the server can drop a double-submit; a new one starts
   * after a successful send. Refresh the page from here once it's sent.
   */
  onSend: (input: { mode: string; body: string; requestId: string }) => Promise<ChatSendResult>;
  maxLength?: number;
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
export default function ChatComposer({ modes, onSend, maxLength }: ChatComposerProps) {
  const [modeKey, setModeKey] = useState(modes[0]?.key ?? "");
  const [body, setBody] = useState("");
  const [requestId, setRequestId] = useState(newRequestId);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Blocks a second click before React re-renders the disabled button.
  const inFlight = useRef(false);
  const fieldId = useId();

  const mode = modes.find((entry) => entry.key === modeKey) ?? modes[0];
  if (!mode) return null;
  const note = mode.tone === "note";
  const blocked = Boolean(mode.disabledReason);

  async function send() {
    const text = body.trim();
    if (!text || blocked || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setError(null);
    try {
      const result = await onSend({ mode: mode.key, body: text, requestId });
      if (result.ok) {
        setBody("");
        setRequestId(newRequestId());
        setModeKey(modes[0].key);
      } else {
        setError(result.error);
      }
    } catch {
      setError("Not sent: I couldn't reach the server. Check the connection and try again.");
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
          disabled={sending || blocked || !body.trim()}
          className={`min-h-[44px] max-w-[45%] shrink-0 rounded-xl px-4 py-2 text-sm font-semibold transition disabled:opacity-50 ${
            note ? "bg-amber-400 text-rich-black hover:bg-amber-300" : "bg-blue-ncs text-white hover:bg-blue-ncs/90"
          }`}
        >
          {mode.sendLabel}
        </button>
      </div>

      {error ? (
        <p role="alert" className="text-sm text-red-300">
          {error}
        </p>
      ) : null}
    </form>
  );
}
