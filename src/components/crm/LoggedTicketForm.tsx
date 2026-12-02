"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

interface LoggedTicketFormProps {
  clients: Array<{ id: string; name: string }>;
  /** Text shared from Android Messages, if the page was opened by a share. */
  initialText: string;
}

type SuggestState = "idle" | "suggesting" | "suggested" | "failed";

interface Suggestion {
  organizationId: string | null;
  title: string;
}

/** The AI's client and title for a text, or null if it couldn't suggest. */
async function requestSuggestion(text: string): Promise<Suggestion | null> {
  try {
    const response = await fetch("/api/admin/tickets/logged/suggest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!response.ok) return null;
    return (await response.json()) as Suggestion;
  } catch {
    return null;
  }
}

const fieldClass =
  "w-full rounded-2xl border border-penn-blue bg-rich-black px-4 py-3 text-base text-text-primary";

export default function LoggedTicketForm({ clients, initialText }: LoggedTicketFormProps) {
  const router = useRouter();
  const [text, setText] = useState(initialText);
  const [organizationId, setOrganizationId] = useState("");
  const [title, setTitle] = useState("");
  const [suggestState, setSuggestState] = useState<SuggestState>(
    initialText.trim() ? "suggesting" : "idle",
  );
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Fields Kyle has changed himself; a late suggestion never overwrites them.
  const editedRef = useRef({ client: false, title: false });
  // Bumped on every text edit; a suggestion for an older text is dropped.
  const textRevisionRef = useRef(0);

  const applySuggestion = useCallback((revision: number, suggestion: Suggestion | null) => {
    if (revision !== textRevisionRef.current) return;
    if (!suggestion) {
      setSuggestState("failed");
      return;
    }
    if (suggestion.organizationId && !editedRef.current.client) {
      setOrganizationId(suggestion.organizationId);
    }
    if (suggestion.title && !editedRef.current.title) {
      setTitle(suggestion.title);
    }
    setSuggestState("suggested");
  }, []);

  useEffect(() => {
    // A share opens the page with text: suggest straight away.
    if (!initialText.trim()) return;
    let current = true;
    const revision = textRevisionRef.current;
    requestSuggestion(initialText).then((suggestion) => {
      if (current) applySuggestion(revision, suggestion);
    });
    return () => {
      current = false;
    };
  }, [initialText, applySuggestion]);

  function suggest() {
    if (!text.trim()) return;
    setSuggestState("suggesting");
    const revision = textRevisionRef.current;
    void requestSuggestion(text).then((suggestion) => applySuggestion(revision, suggestion));
  }

  function changeText(next: string) {
    textRevisionRef.current += 1;
    setText(next);
    // A pending suggestion is for the old text: let Kyle ask again.
    setSuggestState((state) => (state === "suggesting" ? "idle" : state));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setIsSubmitting(true);
    try {
      const response = await fetch("/api/admin/tickets/logged", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ organizationId, title, sharedText: text }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        ticketId?: string;
        error?: string;
      };
      if (!response.ok || !payload.ticketId) {
        throw new Error(payload.error || "Unable to log the ticket.");
      }
      router.push(`/admin/tickets/${payload.ticketId}`);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Unable to log the ticket.");
      setIsSubmitting(false);
    }
  }

  const suggestionNote = {
    idle: null,
    suggesting: "Suggesting a client and title…",
    suggested: "Suggested by AI. Check both before saving.",
    failed: "Couldn't suggest a client and title. Fill them in yourself.",
  }[suggestState];

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      <div className="space-y-2">
        <label htmlFor="logged-text" className="text-sm font-medium text-text-primary">
          Client&apos;s text
        </label>
        <textarea
          id="logged-text"
          value={text}
          onChange={(event) => changeText(event.target.value)}
          required
          maxLength={5000}
          rows={6}
          className={fieldClass}
          placeholder="Paste the text the client sent you."
        />
        <button
          type="button"
          onClick={suggest}
          disabled={!text.trim() || suggestState === "suggesting"}
          className="text-sm font-medium text-blue-ncs disabled:opacity-50"
        >
          Suggest client and title
        </button>
      </div>

      <p aria-live="polite" className="min-h-5 text-sm text-text-secondary">
        {suggestionNote}
      </p>

      <div className="space-y-2">
        <label htmlFor="logged-client" className="text-sm font-medium text-text-primary">
          Client
        </label>
        <select
          id="logged-client"
          value={organizationId}
          onChange={(event) => {
            editedRef.current.client = true;
            setOrganizationId(event.target.value);
          }}
          required
          className={fieldClass}
        >
          <option value="" disabled>
            Choose a client
          </option>
          {clients.map((client) => (
            <option key={client.id} value={client.id}>
              {client.name}
            </option>
          ))}
        </select>
      </div>

      <div className="space-y-2">
        <label htmlFor="logged-title" className="text-sm font-medium text-text-primary">
          Title
        </label>
        <input
          id="logged-title"
          value={title}
          onChange={(event) => {
            editedRef.current.title = true;
            setTitle(event.target.value);
          }}
          required
          maxLength={200}
          className={fieldClass}
        />
      </div>

      {error ? (
        <p role="alert" className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={isSubmitting}
        className="w-full rounded-full bg-blue-ncs px-5 py-3 font-semibold text-white transition hover:bg-lapis-lazuli disabled:opacity-60 sm:w-auto"
      >
        {isSubmitting ? "Logging…" : "Log ticket"}
      </button>
    </form>
  );
}
