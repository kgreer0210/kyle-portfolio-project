"use client";

import { useState, type FormEvent } from "react";
import BankErrorLine from "@/components/crm/BankErrorLine";
import {
  buttonClass,
  callAdmin,
  formatDay,
  formatMoment,
  quietButtonClass,
  useAdminAction,
  type AdminAction,
} from "@/components/crm/bankPanelShared";
import { slotLabels } from "@/components/crm/slotLabels";
import { sendToUploadSlot } from "@/lib/bankDocuments/browserUpload";
import {
  BANK_FILE_ACCEPT,
  MAX_BANK_DOCUMENT_BYTES,
  bankUploadMimeType,
  type BankFileKind,
} from "@/lib/bankDocuments/fileTypes";
import type { AchAuthorizationView, BankDocumentView } from "@/lib/bankDocuments/service";

export interface MadeLink {
  authorizationId: string;
  url: string;
  expiresAt: string;
  replaced: boolean;
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Kyle's own upload into an empty slot, straight to private storage. */
function OwnUpload({
  authorizationId,
  kind,
  action,
}: {
  authorizationId: string;
  kind: BankFileKind;
  action: AdminAction;
}) {
  const { busy, setError, run } = action;
  const [file, setFile] = useState<File | null>(null);
  const failed = "Unable to upload the file. Please try again.";

  function pick(picked: File | null) {
    setFile(picked);
    if (picked && !bankUploadMimeType(picked)) setError("Choose a PDF, JPG, or PNG file.");
    else if (picked && picked.size > MAX_BANK_DOCUMENT_BYTES) setError("That file is over 10 MB.");
    else setError("");
  }

  const mimeType = file ? bankUploadMimeType(file) : null;
  const ready = file !== null && mimeType !== null && file.size <= MAX_BANK_DOCUMENT_BYTES;

  function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !mimeType || !ready) return;
    void run(async () => {
      const slot = await callAdmin<{ uploadId: string; path: string; uploadToken: string }>(
        `/api/admin/ach-authorizations/${authorizationId}/files`,
        "POST",
        failed,
        // Never the file's own name: it may hold an account number.
        { kind, mimeType, size: file.size },
      );
      if (!(await sendToUploadSlot(slot, await file.arrayBuffer(), mimeType))) throw new Error(failed);
      await callAdmin(`/api/admin/bank-uploads/${slot.uploadId}/finish`, "POST", failed);
    });
  }

  return (
    <form onSubmit={upload} className="mt-3">
      <label className="block text-xs font-medium text-text-secondary">
        Upload it yourself (PDF, JPG, or PNG, up to 10 MB)
        <input
          type="file"
          accept={BANK_FILE_ACCEPT}
          disabled={busy}
          onChange={(event) => pick(event.target.files?.[0] ?? null)}
          className="mt-2 block w-full min-w-0 text-sm text-text-primary file:mr-3 file:rounded-full file:border file:border-penn-blue file:bg-transparent file:px-4 file:py-2 file:text-sm file:font-semibold file:text-text-secondary"
        />
      </label>
      <button type="submit" disabled={busy || !ready} className={`mt-3 ${buttonClass}`}>
        {busy ? "Uploading…" : "Upload"}
      </button>
    </form>
  );
}

/** Make, copy or cancel the client's Upload link for this ACH authorization. */
function UploadLinkControls({
  authorizationId,
  openLink,
  clientHasOpenLink,
  made,
  onMade,
}: {
  authorizationId: string;
  openLink: { expiresAt: string } | null;
  clientHasOpenLink: boolean;
  made: MadeLink | null;
  onMade: (made: MadeLink | null) => void;
}) {
  const { busy, error, setError, run } = useAdminAction();
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const path = `/api/admin/ach-authorizations/${authorizationId}/upload-link`;

  const createLink = () =>
    run(async () => {
      const link = await callAdmin<{ url: string; expiresAt: string }>(
        path,
        "POST",
        "Unable to make an upload link.",
      );
      onMade({ ...link, authorizationId, replaced: clientHasOpenLink });
    });

  const cancelLink = () =>
    run(async () => {
      await callAdmin(path, "DELETE", "Unable to cancel the upload link.");
      onMade(null);
    });

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
    } catch {
      setError("Copy didn't work here. Select the link and copy it yourself.");
    }
  }

  return (
    <div className="mt-3">
      <p className="text-sm leading-6 text-text-secondary">
        Get it from the client with a private link. It works once, for 7 days, and you send it
        yourself.
      </p>
      {made ? (
        <div className="mt-3 space-y-3" data-testid="bank-upload-link-made">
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
            <button type="button" onClick={() => copyLink(made.url)} className={buttonClass}>
              {copiedUrl === made.url ? "Copied" : "Copy link"}
            </button>
            <p className="text-xs text-text-secondary">Works until {formatMoment(made.expiresAt)}.</p>
          </div>
        </div>
      ) : openLink ? (
        <p className="mt-3 text-sm text-white">
          An unused link is open until {formatMoment(openLink.expiresAt)}.
        </p>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-3">
        <button type="button" onClick={createLink} disabled={busy} className={buttonClass}>
          {openLink || made ? "Make a new link" : "Create upload link"}
        </button>
        {openLink || made ? (
          <button type="button" onClick={cancelLink} disabled={busy} className={quietButtonClass}>
            Cancel link
          </button>
        ) : null}
      </div>
      <BankErrorLine error={error} />
    </div>
  );
}

/** A file in its slot: download it, or delete it after the Robins warning. */
function KeptFile({
  file,
  authorization,
}: {
  file: BankDocumentView;
  authorization: AchAuthorizationView;
}) {
  const { busy, error, run } = useAdminAction();
  const [confirming, setConfirming] = useState(false);
  const { keepUntil, needsRetentionWarning } = authorization;

  return (
    <div data-testid="bank-document">
      <p className="mt-2 break-words font-semibold text-white">{file.fileName}</p>
      <p className="mt-1 text-sm text-text-secondary">
        Received {formatMoment(file.uploadedAt)} · {file.fileType.toUpperCase()} ·{" "}
        {formatSize(file.fileSize)}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <a
          href={`/api/admin/bank-documents/${file.id}/download`}
          className={buttonClass}
          rel="noreferrer"
        >
          Download
        </a>
        <button
          type="button"
          onClick={() => setConfirming(true)}
          disabled={busy}
          className="ml-auto text-xs font-semibold uppercase tracking-[0.18em] text-text-secondary transition hover:text-red-300 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Delete file
        </button>
      </div>

      {confirming ? (
        <div
          role="alertdialog"
          aria-label="Delete this file"
          className="mt-4 rounded-lg border border-red-400/50 bg-red-950/30 p-4"
        >
          <p className="text-sm leading-6 text-red-100">
            {!needsRetentionWarning
              ? "Delete this file for good? A record that it existed stays here."
              : keepUntil
                ? `Robins requires keeping this until ${formatDay(keepUntil)}. Delete it anyway?`
                : "This authorization hasn't been revoked. Robins requires keeping it until two years after it's revoked. Delete it anyway?"}
          </p>
          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() =>
                run(async () => {
                  await callAdmin(
                    `/api/admin/bank-documents/${file.id}`,
                    "DELETE",
                    "Unable to delete the file.",
                  );
                })
              }
              disabled={busy}
              className="rounded-full border border-red-400 px-4 py-2 text-sm font-semibold text-red-100 transition hover:bg-red-500/20 disabled:opacity-60"
            >
              {needsRetentionWarning ? "Delete anyway" : "Delete file"}
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={quietButtonClass}>
              Keep it
            </button>
          </div>
        </div>
      ) : null}
      <BankErrorLine error={error} />
    </div>
  );
}

/** One of an ACH authorization's two slots. */
export default function BankFileSlot({
  authorization,
  kind,
  clientHasOpenLink,
  made,
  onMade,
}: {
  authorization: AchAuthorizationView;
  kind: BankFileKind;
  clientHasOpenLink: boolean;
  made: MadeLink | null;
  onMade: (made: MadeLink | null) => void;
}) {
  const file = authorization.slots[kind];
  // Held here, not in OwnUpload: if the client's file lands first, the slot
  // fills and Kyle still sees that his own wasn't kept.
  const ownUpload = useAdminAction();
  return (
    <section
      aria-label={slotLabels[kind]}
      className="min-w-0 rounded-lg border border-penn-blue bg-rich-black/40 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h5 className="text-sm font-semibold text-white">{slotLabels[kind]}</h5>
        <p className={`text-xs font-semibold ${file ? "text-emerald-300" : "text-amber-200"}`}>
          {file ? "Received" : "Missing"}
        </p>
      </div>
      {file ? (
        <KeptFile key={file.id} file={file} authorization={authorization} />
      ) : (
        <>
          {kind === "bank_document" ? (
            <UploadLinkControls
              authorizationId={authorization.id}
              openLink={authorization.openLink}
              clientHasOpenLink={clientHasOpenLink}
              made={made}
              onMade={onMade}
            />
          ) : (
            <p className="mt-3 text-sm leading-6 text-text-secondary">
              The ACH debit authorization the client signed outside the site.
            </p>
          )}
          <OwnUpload authorizationId={authorization.id} kind={kind} action={ownUpload} />
        </>
      )}
      <BankErrorLine error={ownUpload.error} />
    </section>
  );
}
