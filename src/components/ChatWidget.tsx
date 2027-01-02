"use client";

import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  extractEmails,
  extractPhones,
  isValidEmail,
  formatUsPhone,
  KYLE_PHONE_E164,
} from "@/lib/chatContact";
import { CONSULT_CALL_URL } from "@/data/contact";
import { trackBookCallClick, trackPhoneClick } from "@/lib/analytics";
import { useEntranceTransition, useHoverMotion } from "@/lib/motionPresets";
import { readTextStream, TextStreamError } from "@/lib/readTextStream";
import { FLOATING_CORNER } from "./floatingControls";
import { useTurnstile } from "./useTurnstile";

const STORAGE_KEY = "kygr_chat_state_v1";
const EMAIL_PROMPT_AFTER_TURNS = 3;
type SendOutcome = "ok" | "rejected" | "failed";
const NO_REPLY_MESSAGE =
  "Your message was saved, but I couldn't reply just now. Please try again in a moment, or reach me directly.";
const CUT_OFF_MESSAGE =
  "Your message was saved, but my reply was cut off. Please try again, or reach me directly.";

type ChatRole = "user" | "assistant";

interface ChatMessage {
  role: ChatRole;
  content: string;
}

interface PersistedState {
  conversationId: string | null;
  /** The ended conversation this one continues. */
  continuedFrom?: string | null;
  /** True until the server accepts a message in the continuation. */
  continuationPending?: boolean;
  visitorName: string | null;
  visitorEmail: string | null;
  messages: ChatMessage[];
}

function loadPersistedState(): PersistedState {
  if (typeof window === "undefined") {
    return {
      conversationId: null,
      visitorName: null,
      visitorEmail: null,
      messages: [],
    };
  }
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        conversationId: null,
        visitorName: null,
        visitorEmail: null,
        messages: [],
      };
    }
    const parsed = JSON.parse(raw) as PersistedState;
    return {
      conversationId: parsed.conversationId ?? null,
      continuedFrom: parsed.continuedFrom ?? null,
      continuationPending: parsed.continuationPending === true,
      visitorName: parsed.visitorName ?? null,
      visitorEmail: parsed.visitorEmail ?? null,
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
    };
  } catch {
    return {
      conversationId: null,
      visitorName: null,
      visitorEmail: null,
      messages: [],
    };
  }
}

function persistState(state: PersistedState) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // sessionStorage may be disabled — fail silently
  }
}

function clearPersistedState() {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* noop */
  }
}

function newConversationId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  // Fallback: minimal RFC-4122 v4 generator for older environments
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export default function ChatWidget({
  turnstileSiteKey,
}: {
  /**
   * Public Turnstile site key, supplied by the server layout only when the
   * server will verify tokens. When undefined the widget skips Turnstile: it
   * loads no script and never waits for a token.
   */
  turnstileSiteKey?: string;
}) {
  // Hydrate from sessionStorage so refresh keeps the conversation alive.
  // loadPersistedState is SSR-safe (returns empty state on the server), and
  // the initial closed-widget DOM doesn't depend on any of these values, so
  // lazy initialization can't cause a hydration mismatch.
  const [persisted] = useState(loadPersistedState);
  const fieldId = useId();
  // On /contact the full pill would sit over the form fields on phones, so
  // the trigger shrinks to its icon there below sm. The text stays as the
  // accessible name.
  const compactTrigger = usePathname() === "/contact";
  const [isOpen, setIsOpen] = useState(false);
  // An empty transition keeps motion's default tuning for the trigger.
  const triggerEntrance = useEntranceTransition({});
  const triggerPress = useHoverMotion(
    { scale: 1.05, transition: { type: "spring", stiffness: 400, damping: 17 } },
    { scale: 0.95 },
  );
  const [conversationId, setConversationId] = useState<string | null>(
    persisted.conversationId,
  );
  const [name, setName] = useState<string | null>(persisted.visitorName);
  const [email, setEmail] = useState<string | null>(persisted.visitorEmail);
  const [messages, setMessages] = useState<ChatMessage[]>(persisted.messages);
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [error, setError] = useState<string | null>(null);
  // The last message is stored but got no reply. It stays in the transcript,
  // and only the reply is retried, so the message is never stored twice.
  const [replyFailed, setReplyFailed] = useState(false);

  // Initial form state (when no name set yet)
  const [initialName, setInitialName] = useState("");
  const [initialMessage, setInitialMessage] = useState("");

  // Email capture state
  const [emailDraft, setEmailDraft] = useState("");
  const [emailDismissed, setEmailDismissed] = useState(false);

  // Confirmation state — shown when the visitor clicks the X or the reset
  // button while they have an active conversation. Closing ends the
  // conversation (clears state, sends the digest), so we make sure they
  // know that before it happens.
  const [confirmingEnd, setConfirmingEnd] = useState(false);

  // Turnstile only gates the first message of a conversation. The server
  // remembers the pass, so a restored conversation needs a new token only
  // when the server has ended it and a new one continues the chat.
  const [gateAccepted, setGateAccepted] = useState(
    persisted.messages.length > 0 && !persisted.continuationPending,
  );
  const gateAcceptedRef = useRef(gateAccepted);
  // The security check could not run or complete. Shows a retry button and
  // the normal ways to reach Kyle instead of letting the message through.
  const [verificationBlocked, setVerificationBlocked] = useState(false);
  const {
    containerRef: turnstileContainerRef,
    getToken: getTurnstileToken,
    reset: resetTurnstile,
    retry: retryTurnstile,
    interactive: turnstileInteractive,
  } = useTurnstile(turnstileSiteKey, isOpen && !gateAccepted);

  // The visitor already gave contact details in chat, so skip the form.
  const sharedContactInChat = messages.some(
    (m) =>
      m.role === "user" &&
      (extractEmails(m.content).length > 0 ||
        extractPhones(m.content).some((phone) => phone !== KYLE_PHONE_E164)),
  );

  // Email prompt becomes visible after enough turns, unless visitor dismissed
  // it or already provided contact details. Fully derived from other state.
  const showEmailPrompt =
    !email &&
    !sharedContactInChat &&
    !emailDismissed &&
    messages.filter((m) => m.role === "user").length >=
      EMAIL_PROMPT_AFTER_TURNS;

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const conversationIdRef = useRef<string | null>(persisted.conversationId);
  const continuedFromRef = useRef<string | null>(persisted.continuedFrom ?? null);
  // Mirrors of name/email so the pagehide handler (registered once at
  // mount) can read the latest values when the visitor closes the tab.
  // Reading them from React state in the handler would close over stale
  // values from the first render.
  const nameRef = useRef<string | null>(persisted.visitorName);
  const emailRef = useRef<string | null>(persisted.visitorEmail);
  // Active AbortController for the in-flight /api/chat stream. When
  // performEnd runs we abort this so a late assistant response can't
  // re-populate state after the conversation has been cleared.
  const streamAbortRef = useRef<AbortController | null>(null);

  // Persist on any state change.
  useEffect(() => {
    persistState({
      conversationId,
      continuedFrom: continuedFromRef.current,
      continuationPending: Boolean(continuedFromRef.current) && !gateAccepted,
      visitorName: name,
      visitorEmail: email,
      messages,
    });
  }, [conversationId, name, email, messages, gateAccepted]);

  // Keep refs in sync so the pagehide handler + cleanup paths read the
  // latest values without taking these as effect dependencies.
  useEffect(() => {
    conversationIdRef.current = conversationId;
  }, [conversationId]);
  useEffect(() => {
    nameRef.current = name;
  }, [name]);
  useEffect(() => {
    emailRef.current = email;
  }, [email]);
  useEffect(() => {
    gateAcceptedRef.current = gateAccepted;
  }, [gateAccepted]);

  // Auto-scroll to bottom on new messages or while streaming.
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, streamingText, isOpen, replyFailed]);

  const finalizeOnClose = useCallback(async () => {
    const id = conversationIdRef.current;
    if (!id) return;
    if (messages.length === 0) return;
    try {
      // navigator.sendBeacon would be ideal but it can't carry JSON cleanly
      // and the body needs to be small. fetch with keepalive is the modern
      // pattern that survives page unload.
      await fetch("/api/chat/end", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          conversationId: id,
          status: "completed",
          visitorName: name,
          visitorEmail: email,
        }),
      });
    } catch {
      // Best-effort — don't block the user.
    }
  }, [email, messages.length, name]);

  // Fire the end-of-conversation digest when the visitor leaves the page.
  // Reads name/email from refs so a tab close right after the visitor
  // saves their email still includes that lead info in the digest. The id
  // stays in storage: if the visitor comes back (reload or back-forward
  // cache), the server says whether it ended and sendMessage recovers.
  useEffect(() => {
    const handler = () => {
      const id = conversationIdRef.current;
      if (!id) return;
      try {
        fetch("/api/chat/end", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          keepalive: true,
          body: JSON.stringify({
            conversationId: id,
            status: "completed",
            visitorName: nameRef.current,
            visitorEmail: emailRef.current,
          }),
        });
      } catch {
        /* noop */
      }
    };
    window.addEventListener("pagehide", handler);
    return () => window.removeEventListener("pagehide", handler);
  }, []);

  const sendMessage = useCallback(
    async (
      nextMessages: ChatMessage[],
      ctx: {
        conversationId: string;
        visitorName: string | null;
        visitorEmail: string | null;
        retry?: boolean;
      },
    ): Promise<SendOutcome> => {
      // Cancel any prior in-flight stream before starting a new one. Also
      // creates the AbortController for THIS request and stashes it in a
      // ref so performEnd() can abort it from outside this closure.
      streamAbortRef.current?.abort();
      const controller = new AbortController();
      streamAbortRef.current = controller;

      // Capture the conversation id at send time. If performEnd() runs
      // (which clears state and resets conversationIdRef.current to null)
      // while this stream is still resolving, we use this captured value
      // to detect that we shouldn't mutate state for the now-orphaned
      // assistant response.
      let startConversationId = ctx.conversationId;
      let continued = false;
      let accepted = false;

      setStreaming(true);
      setStreamingText("");
      setError(null);
      setReplyFailed(false);
      setVerificationBlocked(false);
      let usedToken = false;
      try {
        const post = async (): Promise<Response | null> => {
          // First message only. No token means no request: a blocked or
          // failed script must never become a way around verification.
          let turnstileFields: { turnstileToken?: string } = {};
          usedToken = false;
          if (turnstileSiteKey && !gateAcceptedRef.current) {
            const result = await getTurnstileToken();
            if (continued && controller.signal.aborted) return null;
            if (!result.token) {
              setVerificationBlocked(true);
              setError(
                "The security check didn't load. A content blocker or browser setting may be stopping it.",
              );
              return null;
            }
            usedToken = true;
            turnstileFields = { turnstileToken: result.token };
          }

          return fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: JSON.stringify({
              conversationId: startConversationId,
              canContinue: true,
              ...(continuedFromRef.current
                ? { continuedFrom: continuedFromRef.current }
                : {}),
              // A new conversation doesn't hold the message yet.
              ...(ctx.retry && !continued ? { retry: true } : {}),
              visitorName: ctx.visitorName,
              visitorEmail: ctx.visitorEmail,
              // The server only reads the most recent 40 turns.
              messages: nextMessages.slice(-40),
              ...turnstileFields,
            }),
          });
        };

        let response = await post();
        if (!response) return "rejected";

        // The server ended this conversation (the page was left, or the chat
        // sat idle) and stored nothing. Continue once in a new conversation,
        // which needs its own security check.
        if (response.status === 409) {
          const refusal = await response.clone().json().catch(() => ({}));
          if (refusal.code === "conversation_ended") {
            if (
              controller.signal.aborted ||
              conversationIdRef.current !== startConversationId
            ) {
              return "ok";
            }
            continued = true;
            continuedFromRef.current = startConversationId;
            startConversationId = newConversationId();
            conversationIdRef.current = startConversationId;
            setConversationId(startConversationId);
            resetTurnstile();
            gateAcceptedRef.current = false;
            setGateAccepted(false);

            response = await post();
            if (!response) return controller.signal.aborted ? "ok" : "rejected";
          }
        }

        const noReply = (message: string): SendOutcome => {
          if (
            !controller.signal.aborted &&
            conversationIdRef.current === startConversationId
          ) {
            setError(message);
            setReplyFailed(true);
          }
          return "failed";
        };

        let refusal: string | null = null;
        if (!response.ok) {
          const errBody = await response.json().catch(() => ({}));
          // The server refuses before storing anything, so the visitor can
          // simply send the same message again.
          const code = typeof errBody.code === "string" ? errBody.code : "";
          if (code === "model_unavailable") {
            // The one refusal that comes after the message was stored.
            refusal = errBody.error || NO_REPLY_MESSAGE;
          } else {
            const rejected =
              code === "turnstile_required" ||
              code === "turnstile_failed" ||
              code === "turnstile_unavailable" ||
              code === "storage_unavailable" ||
              code === "rate_limited" ||
              code === "conversation_ended";
            if (code.startsWith("turnstile_")) {
              gateAcceptedRef.current = false;
              setGateAccepted(false);
            }
            if (code === "turnstile_unavailable") setVerificationBlocked(true);
            if (usedToken) resetTurnstile();
            setError(errBody.error || `Chat request failed (${response.status})`);
            return rejected || continued ? "rejected" : "failed";
          }
        }
        accepted = true;
        gateAcceptedRef.current = true;
        setGateAccepted(true);
        if (refusal) return noReply(refusal);

        let accumulated: string;
        try {
          accumulated = await readTextStream(
            response,
            (text) => {
              if (
                !controller.signal.aborted &&
                conversationIdRef.current === startConversationId
              ) {
                setStreamingText(text);
              }
            },
            controller.signal,
          );
        } catch (err) {
          if (!(err instanceof TextStreamError)) throw err;
          return noReply(
            err.reason === "interrupted" ? CUT_OFF_MESSAGE : NO_REPLY_MESSAGE,
          );
        }

        // Final guard: only commit the assistant message if the
        // conversation that started this stream is still the active one.
        if (
          accumulated.trim().length > 0 &&
          !controller.signal.aborted &&
          conversationIdRef.current === startConversationId
        ) {
          setMessages((prev) => [
            ...prev,
            { role: "assistant", content: accumulated },
          ]);
        }
        return "ok";
      } catch (err) {
        // Aborts fire as DOMException(name='AbortError') — they're
        // expected when the user ends the conversation mid-stream and
        // shouldn't surface as an error.
        if (
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return "ok";
        }
        const message =
          err instanceof Error
            ? err.message
            : "Something went wrong. Please try again.";
        setError(message);
        if (usedToken) resetTurnstile();
        return continued && !accepted ? "rejected" : "failed";
      } finally {
        if (streamAbortRef.current === controller) {
          streamAbortRef.current = null;
        }
        setStreaming(false);
        setStreamingText("");
      }
    },
    [getTurnstileToken, resetTurnstile, turnstileSiteKey],
  );

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = initialName.trim();
    const trimmedMessage = initialMessage.trim();
    if (!trimmedMessage) return;

    const id = conversationId ?? newConversationId();
    if (!conversationId) {
      setConversationId(id);
      conversationIdRef.current = id;
    }
    setName(trimmedName);

    const next: ChatMessage[] = [
      ...messages,
      { role: "user", content: trimmedMessage },
    ];
    setMessages(next);
    setInitialName("");
    setInitialMessage("");

    const outcome = await sendMessage(next, {
      conversationId: id,
      visitorName: trimmedName,
      visitorEmail: email,
    });
    if (outcome === "rejected") {
      // Nothing was stored: put the message back in the form to resend.
      setMessages((prev) => prev.slice(0, -1));
      setInitialName(trimmedName);
      setInitialMessage(trimmedMessage);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || streaming || !conversationId) return;

    const next: ChatMessage[] = [
      ...messages,
      { role: "user", content: trimmed },
    ];
    setMessages(next);
    setDraft("");
    const outcome = await sendMessage(next, {
      conversationId,
      visitorName: name,
      visitorEmail: email,
    });
    if (outcome === "rejected") {
      setMessages((prev) => prev.slice(0, -1));
      setDraft(trimmed);
    }
  };

  const handleRetryReply = async () => {
    if (streaming || !conversationId) return;
    const outcome = await sendMessage(messages, {
      conversationId,
      visitorName: name,
      visitorEmail: email,
      retry: true,
    });
    // The message is stored in the earlier conversation whatever happened
    // now, so it stays on screen and can be retried again.
    if (outcome !== "ok") setReplyFailed(true);
  };

  const handleSaveEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = emailDraft.trim();
    if (!isValidEmail(trimmed)) return;
    setEmail(trimmed);
    setEmailDraft("");
  };

  // End the conversation. The digest call is fired-and-forgotten with
  // keepalive: true so the request completes in the background even after
  // local state is cleared and the panel closes. The visitor sees an
  // instant close — no waiting for the AI scoring + email round-trip.
  const performEnd = useCallback(
    (closePanel: boolean) => {
      // Cancel any in-flight assistant stream first. Without this, a late
      // chunk can re-populate `messages` after we just cleared it, which
      // leaves an orphaned transcript with no active conversationId and
      // wedges the widget on next open.
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;

      // Kick off the digest; do NOT await it.
      void finalizeOnClose();
      clearPersistedState();
      setConversationId(null);
      conversationIdRef.current = null;
      continuedFromRef.current = null;
      setName(null);
      setEmail(null);
      setMessages([]);
      setDraft("");
      setStreamingText("");
      setError(null);
      setReplyFailed(false);
      setEmailDismissed(false);
      setVerificationBlocked(false);
      setConfirmingEnd(false);
      gateAcceptedRef.current = false;
      setGateAccepted(false);
      if (closePanel) setIsOpen(false);
    },
    [finalizeOnClose],
  );

  const handleResetConversation = () => {
    if (messages.length === 0) {
      performEnd(false);
      return;
    }
    setConfirmingEnd(true);
  };

  const handleClose = () => {
    // No active conversation? Just hide the panel — nothing to confirm,
    // nothing to email.
    if (messages.length === 0) {
      setIsOpen(false);
      return;
    }
    setConfirmingEnd(true);
  };

  const retryVerification = () => {
    setVerificationBlocked(false);
    setError(null);
    retryTurnstile();
  };

  const handleCancelEnd = () => setConfirmingEnd(false);
  const handleConfirmEnd = () => performEnd(true);

  // Keyed on messages only: visitors who skip the optional name still need
  // the composer.
  const showInitialForm = messages.length === 0;

  return (
    <>
      {/* Floating trigger bubble */}
      <AnimatePresence>
        {!isOpen && (
          <motion.button
            key="chat-trigger"
            onClick={() => setIsOpen(true)}
            className={`${FLOATING_CORNER} z-40 bg-blue-ncs-strong hover:bg-lapis-lazuli text-white rounded-full shadow-lg hover:shadow-xl flex items-center justify-center gap-2 min-h-[48px] ${compactTrigger ? "min-w-[48px] p-3 sm:px-4 sm:py-3" : "px-4 py-3"}`}
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 20 }}
            transition={triggerEntrance}
            {...triggerPress}
          >
            <svg
              aria-hidden="true"
              className="w-5 h-5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
              />
            </svg>
            <span
              className={`text-sm font-semibold${compactTrigger ? " sr-only sm:not-sr-only" : ""}`}
            >
              Chat with my AI
            </span>
          </motion.button>
        )}
      </AnimatePresence>

      {/* Chat panel */}
      <AnimatePresence>
        {isOpen && (
          <motion.div
            key="chat-panel"
            className={`${FLOATING_CORNER} z-50 w-[calc(100vw-2rem)] sm:w-[400px] h-[600px] max-h-[calc(100vh-2rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] supports-[height:100dvh]:max-h-[calc(100dvh-2rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] bg-(--color-oxford-blue) border border-(--color-penn-blue) rounded-xl shadow-2xl flex flex-col overflow-hidden`}
            initial={{ opacity: 0, scale: 0.9, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 10 }}
            transition={{ type: "spring", stiffness: 320, damping: 28 }}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-(--color-penn-blue) bg-(--color-rich-black)">
              <div className="flex items-center gap-2">
                <div className="w-2 h-2 rounded-full bg-green-400 animate-pulse" />
                <div>
                  <h3 className="text-sm font-semibold text-(--color-text-headings)">
                    Kyle&apos;s assistant
                  </h3>
                  <p className="text-xs text-(--color-text-secondary)">
                    Powered by AI · Real conversations
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1">
                {messages.length > 0 && (
                  <button
                    onClick={handleResetConversation}
                    className="text-(--color-text-secondary) hover:text-(--color-text-primary) p-1 transition-colors"
                    aria-label="Start a new conversation"
                    title="Start over"
                  >
                    <svg
                      className="w-4 h-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M4 4v5h5M20 20v-5h-5M4 9a9 9 0 0114.65-3.9M20 15a9 9 0 01-14.65 3.9"
                      />
                    </svg>
                  </button>
                )}
                <button
                  onClick={handleClose}
                  className="text-(--color-text-secondary) hover:text-(--color-text-primary) p-1 transition-colors"
                  aria-label="Close chat"
                >
                  <svg
                    className="w-5 h-5"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M6 18L18 6M6 6l12 12"
                    />
                  </svg>
                </button>
              </div>
            </div>

            {/* Calendly CTA — always visible at top */}
            <div className="px-4 py-2 bg-(--color-penn-blue)/40 border-b border-(--color-penn-blue) flex items-center justify-between gap-2">
              <span className="text-xs text-(--color-text-secondary)">
                Ready to talk to Kyle directly?
              </span>
              <a
                href={CONSULT_CALL_URL}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => trackBookCallClick("chat")}
                className="text-xs font-semibold bg-blue-ncs-strong hover:bg-lapis-lazuli text-white px-3 py-1.5 rounded-md transition-colors whitespace-nowrap"
              >
                Book a 30-min call
              </a>
            </div>

            {/* Messages */}
            <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
              {showInitialForm ? (
                <form onSubmit={handleStart} className="space-y-3 pt-2">
                  <div>
                    <p className="text-sm text-(--color-text-primary) mb-3">
                      Hey there. I&apos;m Kyle&apos;s assistant — ask me anything about
                      his work, services, or how to get started. Or pick a question below:
                    </p>
                    <div className="flex flex-wrap gap-2 mb-3">
                      {[
                        "What do you build?",
                        "How do I work with you?",
                        "What's the first step?",
                        "What have you built before?",
                      ].map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          onClick={() => setInitialMessage(prompt)}
                          className="text-xs bg-(--color-rich-black) border border-(--color-penn-blue) hover:border-blue-ncs text-(--color-text-secondary) hover:text-(--color-text-primary) px-3 py-1.5 rounded-full transition-colors"
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label
                      htmlFor={`${fieldId}-name`}
                      className="block text-xs font-semibold text-(--color-text-secondary) mb-1"
                    >
                      First name
                    </label>
                    <input
                      id={`${fieldId}-name`}
                      type="text"
                      autoComplete="given-name"
                      value={initialName}
                      onChange={(e) => setInitialName(e.target.value)}
                      placeholder="What should I call you? (optional)"
                      maxLength={100}
                      className="w-full bg-(--color-rich-black) border border-(--color-penn-blue) text-(--color-text-primary) text-base rounded-md px-3 py-2 focus:outline-none focus:border-blue-ncs"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor={`${fieldId}-message`}
                      className="block text-xs font-semibold text-(--color-text-secondary) mb-1"
                    >
                      What brought you here?
                    </label>
                    <textarea
                      id={`${fieldId}-message`}
                      value={initialMessage}
                      onChange={(e) => setInitialMessage(e.target.value)}
                      placeholder="A short note about what you're trying to figure out — even a rough idea is fine."
                      maxLength={2000}
                      required
                      rows={4}
                      className="w-full bg-(--color-rich-black) border border-(--color-penn-blue) text-(--color-text-primary) text-base rounded-md px-3 py-2 focus:outline-none focus:border-blue-ncs resize-none"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={
                      !initialMessage.trim() ||
                      streaming
                    }
                    className="w-full bg-blue-ncs-strong hover:bg-lapis-lazuli disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-semibold py-2 rounded-md transition-colors"
                  >
                    {streaming ? "Starting…" : "Start the conversation"}
                  </button>
                  {error && (
                    <div
                      role="alert"
                      className="text-xs text-red-300 bg-red-900/30 border border-red-900/40 px-3 py-2 rounded-md"
                    >
                      {error}
                    </div>
                  )}
                  {verificationBlocked && (
                    <VerificationFallback onRetry={retryVerification} />
                  )}
                </form>
              ) : (
                <>
                  {messages.map((m, idx) => (
                    <ChatBubble key={idx} role={m.role} content={m.content} />
                  ))}
                  {streaming && streamingText && (
                    <ChatBubble role="assistant" content={streamingText} />
                  )}
                  {streaming && !streamingText && (
                    <div className="flex justify-start">
                      <div
                        className="bg-(--color-rich-black) border border-(--color-penn-blue) rounded-2xl rounded-bl-sm px-3 py-3 flex items-center gap-1"
                        aria-label="Assistant is typing"
                      >
                        <div className="w-2 h-2 rounded-full bg-(--color-text-secondary) animate-bounce [animation-delay:-0.3s]" />
                        <div className="w-2 h-2 rounded-full bg-(--color-text-secondary) animate-bounce [animation-delay:-0.15s]" />
                        <div className="w-2 h-2 rounded-full bg-(--color-text-secondary) animate-bounce" />
                      </div>
                    </div>
                  )}
                  {error && (
                    <div
                      role="alert"
                      className="text-xs text-red-300 bg-red-900/30 border border-red-900/40 px-3 py-2 rounded-md"
                    >
                      {error}
                    </div>
                  )}
                  {replyFailed && !verificationBlocked && (
                    <VerificationFallback
                      label="Try again"
                      onRetry={() => void handleRetryReply()}
                    />
                  )}
                  {verificationBlocked && (
                    <VerificationFallback onRetry={retryVerification} />
                  )}
                </>
              )}
              {turnstileSiteKey && !gateAccepted && (
                <div>
                  {turnstileInteractive && (
                    <p className="text-xs text-(--color-text-secondary) mb-1">
                      Quick security check
                    </p>
                  )}
                  <div ref={turnstileContainerRef} />
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Email prompt (mid-conversation, dismissible) */}
            {showEmailPrompt && !showInitialForm && (
              <div className="px-4 py-3 border-t border-(--color-penn-blue) bg-(--color-rich-black)">
                <p className="text-xs text-(--color-text-secondary) mb-2">
                  Want me to send Kyle a summary of this so he can follow up?
                  Drop your email — totally optional.
                </p>
                <form onSubmit={handleSaveEmail} className="flex gap-2">
                  <input
                    type="email"
                    aria-label="Your email"
                    autoComplete="email"
                    value={emailDraft}
                    onChange={(e) => setEmailDraft(e.target.value)}
                    placeholder="you@example.com"
                    maxLength={255}
                    className="flex-1 bg-(--color-oxford-blue) border border-(--color-penn-blue) text-(--color-text-primary) text-base rounded-md px-2 py-1.5 min-w-0 focus:outline-none focus:border-blue-ncs"
                  />
                  <button
                    type="submit"
                    disabled={!isValidEmail(emailDraft)}
                    className="text-xs font-semibold bg-blue-ncs-strong hover:bg-lapis-lazuli disabled:opacity-50 disabled:cursor-not-allowed text-white px-3 py-1.5 rounded-md transition-colors"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setEmailDismissed(true)}
                    className="text-xs text-(--color-text-secondary) hover:text-(--color-text-primary) px-2 py-1.5 transition-colors"
                  >
                    No thanks
                  </button>
                </form>
              </div>
            )}

            {/* End-of-conversation confirmation overlay */}
            <AnimatePresence>
              {confirmingEnd && (
                <motion.div
                  key="end-confirm"
                  className="absolute inset-0 z-10 bg-(--color-rich-black)/85 backdrop-blur-sm flex items-center justify-center px-5"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.15 }}
                >
                  <motion.div
                    className="w-full bg-(--color-oxford-blue) border border-(--color-penn-blue) rounded-lg shadow-xl p-5"
                    initial={{ scale: 0.95, y: 10 }}
                    animate={{ scale: 1, y: 0 }}
                    exit={{ scale: 0.95, y: 10 }}
                    transition={{
                      type: "spring",
                      stiffness: 320,
                      damping: 28,
                    }}
                  >
                    <h4 className="text-sm font-semibold text-(--color-text-headings) mb-2">
                      End this conversation?
                    </h4>
                    <p className="text-xs text-(--color-text-secondary) mb-4 leading-relaxed">
                      If you leave now, this chat ends and Kyle will get a
                      summary by email. You won&apos;t be able to pick this
                      conversation back up — you&apos;ll start fresh next time
                      you open the chat.
                    </p>
                    <div className="flex flex-col gap-2">
                      <button
                        onClick={handleConfirmEnd}
                        className="bg-blue-ncs-strong hover:bg-lapis-lazuli text-white text-sm font-semibold py-2 rounded-md transition-colors"
                      >
                        End conversation
                      </button>
                      <button
                        onClick={handleCancelEnd}
                        className="text-(--color-text-secondary) hover:text-(--color-text-primary) text-sm py-2 transition-colors"
                      >
                        Keep chatting
                      </button>
                    </div>
                  </motion.div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Composer (only after initial form) */}
            {!showInitialForm && (
              <form
                onSubmit={handleSend}
                className="px-3 py-3 border-t border-(--color-penn-blue) bg-(--color-rich-black) flex gap-2"
              >
                <input
                  type="text"
                  aria-label="Your message"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder={
                    streaming ? "Kyle's AI is replying…" : "Type a message…"
                  }
                  disabled={streaming}
                  maxLength={4000}
                  className="flex-1 bg-(--color-oxford-blue) border border-(--color-penn-blue) text-(--color-text-primary) text-base rounded-md px-3 py-2 min-w-0 focus:outline-none focus:border-blue-ncs disabled:opacity-60"
                />
                <button
                  type="submit"
                  disabled={!draft.trim() || streaming}
                  className="bg-blue-ncs-strong hover:bg-lapis-lazuli disabled:opacity-50 disabled:cursor-not-allowed text-white px-4 py-2 rounded-md transition-colors text-sm font-semibold"
                  aria-label="Send message"
                >
                  Send
                </button>
              </form>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

function VerificationFallback({
  onRetry,
  label = "Try the security check again",
}: {
  onRetry: () => void;
  label?: string;
}) {
  return (
    <div className="text-xs text-(--color-text-secondary) bg-(--color-rich-black) border border-(--color-penn-blue) px-3 py-3 rounded-md space-y-2">
      <button
        type="button"
        onClick={onRetry}
        className="font-semibold bg-blue-ncs-strong hover:bg-lapis-lazuli text-white px-3 py-1.5 rounded-md transition-colors"
      >
        {label}
      </button>
      <p>
        Or reach me directly: call{" "}
        <a
          href={`tel:${KYLE_PHONE_E164}`}
          onClick={() => trackPhoneClick("chat")}
          className="text-(--color-text-primary) underline"
        >
          {formatUsPhone(KYLE_PHONE_E164)}
        </a>{" "}
        or use the{" "}
        <Link href="/contact" className="text-(--color-text-primary) underline">
          contact form
        </Link>
        .
      </p>
    </div>
  );
}

function ChatBubble({
  role,
  content,
}: {
  role: ChatRole;
  content: string;
}) {
  const isUser = role === "user";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={
          isUser
            ? "max-w-[85%] bg-blue-ncs-strong text-white text-sm rounded-2xl rounded-br-sm px-3 py-2 whitespace-pre-wrap"
            : "max-w-[85%] bg-(--color-rich-black) border border-(--color-penn-blue) text-(--color-text-primary) text-sm rounded-2xl rounded-bl-sm px-3 py-2 whitespace-pre-wrap"
        }
      >
        {content}
      </div>
    </div>
  );
}
