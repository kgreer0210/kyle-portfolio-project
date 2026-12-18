"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { BankDocumentView } from "@/lib/bankDocuments/service";

interface BankDocumentsPanelProps {
  organizationId: string;
  documents: BankDocumentView[];
  openLink: { expiresAt: string } | null;
  /** Today in Kyle's time zone (YYYY-MM-DD): the latest Revocation date. */
  today: string;
}

/** "2026-12-18" as "Dec 18, 2026", with no time zone shift. */
function formatDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatMoment(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function readError(response: Response, fallback: string): Promise<string> {
  const payload = (await response.json().catch(() => null)) as { error?: string } | null;
  return payload?.error || fallback;
}

const buttonClass =
  "rounded-full border border-blue-ncs px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-ncs/20 disabled:cursor-not-allowed disabled:opacity-60";
const quietButtonClass =
  "rounded-full border border-penn-blue px-4 py-2 text-sm font-semibold text-text-secondary transition hover:border-blue-ncs hover:text-white disabled:cursor-not-allowed disabled:opacity-60";

function UploadLinkControls({
  organizationId,
  openLink,
}: {
  organizationId: string;
  openLink: { expiresAt: string } | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [made, setMade] = useState<{ url: string; expiresAt: string; replaced: boolean } | null>(null);
  const [copied, setCopied] = useState(false);

  async function createLink() {
    setBusy(true);
    setError("");
    setCopied(false);
    try {
      const response = await fetch(`/api/admin/clients/${organizationId}/bank-upload-link`, {
        method: "POST",
      });
      if (!response.ok) throw new Error(await readError(response, "Unable to make an upload link."));
      const payload = (await response.json()) as { url: string; expiresAt: string };
      setMade({ ...payload, replaced: openLink !== null });
      router.refresh();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : "Unable to make an upload link.");
    } finally {
      setBusy(false);
    }
  }

  async function cancelLink() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/clients/${organizationId}/bank-upload-link`, {
        method: "DELETE",
      });
      if (!response.ok) throw new Error(await readError(response, "Unable to cancel the upload link."));
      setMade(null);
      router.refresh();
    } catch (cancelError) {
      setError(cancelError instanceof Error ? cancelError.message : "Unable to cancel the upload link.");
    } finally {
      setBusy(false);
    }
  }

  async function copyLink() {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.url);
      setCopied(true);
    } catch {
      setError("Copy didn't work here. Select the link and copy it yourself.");
    }
  }

  return (
    <div className="rounded-lg border border-penn-blue bg-rich-black/40 p-4">
      <p className="text-xs font-medium text-text-secondary">Upload link</p>
      <p className="mt-2 text-sm leading-6 text-text-secondary">
        A private link for this client to send one voided check or direct deposit form. It works
        once, for 7 days, and you send it yourself.
      </p>

      {made ? (
        <div className="mt-4 space-y-3" data-testid="bank-upload-link-made">
          <p className="text-sm font-semibold text-white">
            Copy this link now. It won&apos;t be shown again.
          </p>
          {made.replaced ? (
            <p className="text-sm text-amber-200">The client&apos;s previous link no longer works.</p>
          ) : null}
          <input
            readOnly
            value={made.url}
            aria-label="Upload link"
            onFocus={(event) => event.currentTarget.select()}
            className="w-full min-w-0 rounded-lg border border-penn-blue bg-rich-black px-3 py-2 font-mono text-xs text-text-primary"
          />
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={copyLink} className={buttonClass}>
              {copied ? "Copied" : "Copy link"}
            </button>
            <p className="text-xs text-text-secondary">Works until {formatMoment(made.expiresAt)}.</p>
          </div>
        </div>
      ) : openLink ? (
        <p className="mt-4 text-sm text-white">
          An unused link is open until {formatMoment(openLink.expiresAt)}.
        </p>
      ) : (
        <p className="mt-4 text-sm text-text-secondary">No open link.</p>
      )}

      <div className="mt-4 flex flex-wrap gap-3">
        <button type="button" onClick={createLink} disabled={busy} className={buttonClass}>
          {openLink || made ? "Make a new link" : "Create upload link"}
        </button>
        {openLink || made ? (
          <button type="button" onClick={cancelLink} disabled={busy} className={quietButtonClass}>
            Cancel link
          </button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-red-300">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function BankDocumentRow({ document, today }: { document: BankDocumentView; today: string }) {
  const router = useRouter();
  const [revocationDate, setRevocationDate] = useState(document.revocationDate ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deleted = document.deletedAt !== null;

  async function saveRevocationDate() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/bank-documents/${document.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revocationDate: revocationDate || null }),
      });
      if (!response.ok) throw new Error(await readError(response, "Unable to save the Revocation date."));
      router.refresh();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Unable to save the Revocation date.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteFile() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/bank-documents/${document.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(await readError(response, "Unable to delete the Bank document."));
      setConfirmingDelete(false);
      router.refresh();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "Unable to delete the Bank document.");
    } finally {
      setBusy(false);
    }
  }

  const unsavedDate = revocationDate !== (document.revocationDate ?? "");

  return (
    <li
      className={`rounded-lg border border-penn-blue bg-rich-black/40 p-4 ${deleted ? "opacity-60" : ""}`}
      data-testid="bank-document"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words font-semibold text-white">{document.fileName}</p>
          <p className="mt-1 text-sm text-text-secondary">
            Received {formatMoment(document.uploadedAt)} · {document.fileType.toUpperCase()} ·{" "}
            {formatSize(document.fileSize)}
          </p>
        </div>
        {deleted ? (
          <p className="text-sm font-semibold text-text-secondary">
            File deleted {formatMoment(document.deletedAt as string)}
          </p>
        ) : (
          <a
            href={`/api/admin/bank-documents/${document.id}/download`}
            className={buttonClass}
            rel="noreferrer"
          >
            Download
          </a>
        )}
      </div>

      <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs font-medium text-text-secondary">Revocation date</dt>
          <dd className="mt-1 text-white">
            {document.revocationDate ? formatDay(document.revocationDate) : "Active (not revoked)"}
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-text-secondary">Keep until</dt>
          <dd className="mt-1 text-white">
            {document.keepUntil
              ? formatDay(document.keepUntil)
              : "Two years after it's revoked"}
          </dd>
        </div>
      </dl>

      {deleted ? null : (
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs font-medium text-text-secondary">
            Set Revocation date
            <input
              type="date"
              value={revocationDate}
              max={today}
              onChange={(event) => setRevocationDate(event.target.value)}
              className="rounded-lg border border-penn-blue bg-rich-black px-3 py-2 text-sm text-text-primary"
            />
          </label>
          <button
            type="button"
            onClick={saveRevocationDate}
            disabled={busy || !unsavedDate}
            className={quietButtonClass}
          >
            Save date
          </button>
          <button
            type="button"
            onClick={() => setConfirmingDelete(true)}
            disabled={busy}
            className="ml-auto text-xs font-semibold uppercase tracking-[0.18em] text-text-secondary transition hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Delete file
          </button>
        </div>
      )}

      {confirmingDelete && !deleted ? (
        <div role="alertdialog" aria-label="Delete this file" className="mt-4 rounded-lg border border-red-400/50 bg-red-950/30 p-4">
          {document.needsRetentionWarning ? (
            <p className="text-sm leading-6 text-red-100">
              {document.keepUntil
                ? `Robins requires keeping this until ${formatDay(document.keepUntil)}.`
                : "This authorization hasn't been revoked. Robins requires keeping it until two years after it's revoked."}{" "}
              Delete it anyway?
            </p>
          ) : (
            <p className="text-sm leading-6 text-red-100">
              Delete this file for good? A record that it existed stays here.
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={deleteFile}
              disabled={busy}
              className="rounded-full border border-red-400 px-4 py-2 text-sm font-semibold text-red-100 transition hover:bg-red-500/20 disabled:opacity-60"
            >
              {document.needsRetentionWarning ? "Delete anyway" : "Delete file"}
            </button>
            <button type="button" onClick={() => setConfirmingDelete(false)} className={quietButtonClass}>
              Keep it
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-3 text-sm text-red-300">
          {error}
        </p>
      ) : null}
    </li>
  );
}

/** The Bank documents tab on a client record (admin only). */
export default function BankDocumentsPanel({
  organizationId,
  documents,
  openLink,
  today,
}: BankDocumentsPanelProps) {
  return (
    <div className="admin-panel p-6">
      <h3 className="text-xl font-semibold text-white">Bank documents</h3>
      <p className="mt-2 text-sm text-text-secondary">
        Voided checks and direct deposit forms for ACH authorization. Private to you; clients
        never see this tab. Robins requires keeping each one two years after it&apos;s revoked.
      </p>
      <div className="mt-5">
        <UploadLinkControls organizationId={organizationId} openLink={openLink} />
      </div>
      {documents.length === 0 ? (
        <p className="mt-6 text-sm text-text-secondary">No Bank documents yet.</p>
      ) : (
        <ul className="mt-6 space-y-3">
          {documents.map((document) => (
            <BankDocumentRow key={document.id} document={document} today={today} />
          ))}
        </ul>
      )}
    </div>
  );
}
