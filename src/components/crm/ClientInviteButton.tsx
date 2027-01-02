"use client";

import { useState } from "react";
import { callAdmin, useAdminAction } from "./bankPanelShared";

interface ClientInviteButtonProps {
  organizationId: string;
  hasMember: boolean;
}

/** Let an admin send the deferred invite or resend an expired invitation. */
export default function ClientInviteButton({
  organizationId,
  hasMember,
}: ClientInviteButtonProps) {
  const { busy, error, run } = useAdminAction();
  const [message, setMessage] = useState("");

  function sendInvite() {
    setMessage("");
    // The page refreshes after a failure too: the membership may be saved.
    return run(async () => {
      await callAdmin(
        `/api/admin/clients/${organizationId}/invite`,
        "POST",
        "Unable to send the portal invite.",
      );
      setMessage(hasMember ? "Portal invite resent." : "Portal invite sent.");
    });
  }

  return (
    <div className="mt-4 space-y-2">
      <button
        type="button"
        onClick={sendInvite}
        disabled={busy}
        className="rounded-full border border-blue-ncs px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-ncs/20 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {busy
          ? "Sending..."
          : hasMember
            ? "Resend portal invite"
            : "Send portal invite"}
      </button>
      {message ? <p className="text-sm text-emerald-300">{message}</p> : null}
      {error ? (
        <p role="alert" className="break-words text-sm text-red-300">
          {error}
        </p>
      ) : null}
    </div>
  );
}
