"use client";

import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";

interface UnmatchedTextActionsProps {
  unmatchedTextId: string;
  clients: Array<{ id: string; name: string }>;
}

const fieldClass =
  "w-full rounded-2xl border border-penn-blue bg-rich-black px-4 py-3 text-base text-text-primary";

async function post(path: string, body?: unknown) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    organizationId?: string;
    moved?: number;
    error?: string;
  };
  if (!response.ok) throw new Error(payload.error || "Something went wrong.");
  return payload;
}

/** Assign an Unmatched text to a client (saving the number) or ignore it. */
export default function UnmatchedTextActions({ unmatchedTextId, clients }: UnmatchedTextActionsProps) {
  const router = useRouter();
  const [organizationId, setOrganizationId] = useState("");
  const [contactName, setContactName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `/api/admin/unmatched-texts/${encodeURIComponent(unmatchedTextId)}`;

  async function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const result = await post(`${base}/assign`, { organizationId, contactName });
      // Back to this page with the result: the moved texts leave the list
      // and a link to the client's conversation shows.
      const query = new URLSearchParams({
        assigned: result.organizationId ?? organizationId,
        moved: String(result.moved ?? 1),
      });
      router.replace(`/admin/tickets/unmatched?${query}`);
      setBusy(false);
    } catch (assignError) {
      setError(assignError instanceof Error ? assignError.message : "Unable to assign the text.");
      setBusy(false);
    }
  }

  async function ignore() {
    setError("");
    setBusy(true);
    try {
      await post(`${base}/ignore`);
      router.refresh();
    } catch (ignoreError) {
      setError(ignoreError instanceof Error ? ignoreError.message : "Unable to ignore the text.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={assign} className="mt-4 grid gap-3 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end">
      <div className="space-y-1">
        <label htmlFor={`client-${unmatchedTextId}`} className="text-xs text-text-secondary">
          Client
        </label>
        <select
          id={`client-${unmatchedTextId}`}
          required
          value={organizationId}
          onChange={(event) => setOrganizationId(event.target.value)}
          className={fieldClass}
        >
          <option value="">Choose a client</option>
          {clients.map((client) => (
            <option key={client.id} value={client.id}>
              {client.name}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1">
        <label htmlFor={`contact-${unmatchedTextId}`} className="text-xs text-text-secondary">
          Contact name
        </label>
        <input
          id={`contact-${unmatchedTextId}`}
          required
          maxLength={200}
          value={contactName}
          onChange={(event) => setContactName(event.target.value)}
          className={fieldClass}
        />
      </div>
      <button
        type="submit"
        disabled={busy}
        className="rounded-full bg-blue-ncs px-5 py-3 font-semibold text-white transition hover:bg-lapis-lazuli disabled:opacity-60"
      >
        Assign
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={ignore}
        className="rounded-full border border-penn-blue px-5 py-3 font-medium text-text-secondary transition hover:border-blue-ncs hover:text-white disabled:opacity-60"
      >
        Ignore
      </button>
      {error ? (
        <p role="alert" className="text-sm text-red-300 sm:col-span-4">
          {error}
        </p>
      ) : null}
    </form>
  );
}
