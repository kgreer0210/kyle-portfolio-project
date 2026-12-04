"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface HeldTextActionsProps {
  heldConversationId: string;
  /** `H7`, for the buttons' accessible names. */
  label: string;
}

/** Approve a held conversation into a Ticket, or ignore it (#181). */
export default function HeldTextActions({ heldConversationId, label }: HeldTextActionsProps) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `/api/admin/held-texts/${encodeURIComponent(heldConversationId)}`;

  async function act(action: "approve" | "ignore") {
    setError("");
    setBusy(true);
    try {
      const response = await fetch(`${base}/${action}`, { method: "POST" });
      const payload = (await response.json().catch(() => ({}))) as { ticketId?: string; error?: string };
      if (!response.ok) {
        setError(payload.error || `Unable to ${action} the held text.`);
        // Settled elsewhere (by SMS, say): show its current state.
        if (response.status === 409) router.refresh();
        setBusy(false);
        return;
      }
      if (action === "approve" && payload.ticketId) {
        router.push(`/admin/tickets/${payload.ticketId}`);
        return;
      }
      router.refresh();
      setBusy(false);
    } catch {
      setError(`Unable to ${action} the held text.`);
      setBusy(false);
    }
  }

  return (
    <div className="mt-4 flex flex-wrap items-center gap-3">
      <button
        type="button"
        disabled={busy}
        onClick={() => act("approve")}
        aria-label={`Approve ${label}`}
        className="rounded-full bg-blue-ncs px-5 py-3 font-semibold text-white transition hover:bg-lapis-lazuli disabled:opacity-60"
      >
        Approve
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => act("ignore")}
        aria-label={`Ignore ${label}`}
        className="rounded-full border border-penn-blue px-5 py-3 font-medium text-text-secondary transition hover:border-blue-ncs hover:text-white disabled:opacity-60"
      >
        Ignore
      </button>
      {error ? (
        <p role="alert" className="w-full text-sm text-red-300">
          {error}
        </p>
      ) : null}
    </div>
  );
}
