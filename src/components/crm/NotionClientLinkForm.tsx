"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";

/** Set a client's Notion Client link, used for the Client relation on Ticket tasks. */
export default function NotionClientLinkForm({
  organizationId,
  initialUrl,
}: {
  organizationId: string;
  initialUrl: string | null;
}) {
  const router = useRouter();
  const [url, setUrl] = useState(initialUrl || "");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsSubmitting(true);
    setError("");
    setMessage("");

    try {
      const response = await fetch(`/api/admin/clients/${organizationId}/notion`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notionClientUrl: url }),
      });
      const payload = (await response.json()) as { error?: string; notionClientUrl?: string | null };
      if (!response.ok) {
        throw new Error(payload.error || "Unable to save the Notion link.");
      }
      setMessage(payload.notionClientUrl ? "Notion link saved." : "Notion link removed.");
      router.refresh();
    } catch (submitError) {
      setError(
        submitError instanceof Error ? submitError.message : "Unable to save the Notion link.",
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <label htmlFor="notion-client-url" className="sr-only">
        Notion Client link
      </label>
      <input
        id="notion-client-url"
        type="url"
        inputMode="url"
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        placeholder="https://www.notion.so/…"
        className="w-full min-w-0 rounded-2xl border border-penn-blue bg-rich-black px-4 py-3 text-sm"
      />

      {error ? (
        <p className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="text-sm text-text-secondary" role="status">
          {message}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={isSubmitting}
          className="rounded-full border border-penn-blue px-4 py-2 text-sm font-semibold text-text-primary transition hover:border-blue-ncs disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSubmitting ? "Saving..." : "Save Notion link"}
        </button>
        {initialUrl ? (
          <a
            href={initialUrl}
            target="_blank"
            rel="noreferrer"
            className="text-sm text-blue-ncs transition hover:text-white"
          >
            Open in Notion
          </a>
        ) : null}
      </div>
    </form>
  );
}
