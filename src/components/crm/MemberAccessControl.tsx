"use client";

import { useState } from "react";
import { buttonClass, callAdmin, quietButtonClass, useAdminAction } from "./bankPanelShared";

interface MemberAccessControlProps {
  organizationId: string;
  userId: string;
  memberName: string;
  disabled: boolean;
}

/** Revoke (after confirming) or restore one portal member's access. */
export default function MemberAccessControl({
  organizationId,
  userId,
  memberName,
  disabled,
}: MemberAccessControlProps) {
  const { busy, error, setError, run } = useAdminAction();
  const [confirming, setConfirming] = useState(false);

  function change(action: "revoke" | "restore") {
    return run(async () => {
      await callAdmin(
        `/api/admin/clients/${organizationId}/members/${userId}`,
        "PATCH",
        "Unable to change portal access.",
        { action },
      );
      setConfirming(false);
    });
  }

  return (
    <div className="mt-4">
      {disabled ? (
        <button type="button" onClick={() => change("restore")} disabled={busy} className={buttonClass}>
          {busy ? "Restoring..." : "Restore access"}
        </button>
      ) : confirming ? (
        <div
          role="alertdialog"
          aria-label="Revoke portal access"
          className="rounded-lg border border-red-400/50 bg-red-950/30 p-4"
        >
          <p className="break-words text-sm leading-6 text-red-100">
            Revoke portal access for {memberName}? They lose access to the
            portal for every client they belong to and stop getting Ticket
            emails. Their saved mobile numbers and any open Upload links keep
            working. You can restore access later.
          </p>
          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => change("revoke")}
              disabled={busy}
              className="rounded-full border border-red-400 px-4 py-2 text-sm font-semibold text-red-100 transition hover:bg-red-500/20 disabled:opacity-60"
            >
              {busy ? "Revoking..." : "Confirm revoke"}
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirming(false);
                setError("");
              }}
              disabled={busy}
              className={quietButtonClass}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => {
            setError("");
            setConfirming(true);
          }}
          disabled={busy}
          className={quietButtonClass}
        >
          Revoke access
        </button>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-red-300">
          {error}
        </p>
      ) : null}
    </div>
  );
}
