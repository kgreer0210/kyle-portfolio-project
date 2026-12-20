"use client";

import { useState } from "react";
import BankFileSlot, { type MadeLink } from "@/components/crm/BankFileSlot";
import {
  buttonClass,
  callAdmin,
  formatDay,
  formatMoment,
  quietButtonClass,
  useAdminAction,
} from "@/components/crm/bankPanelShared";
import { slotLabels } from "@/components/crm/slotLabels";
import type { AchAuthorizationView } from "@/lib/bankDocuments/service";

interface BankDocumentsPanelProps {
  organizationId: string;
  /** Null when they couldn't be loaded, which is never shown as "none". */
  authorizations: AchAuthorizationView[] | null;
  /** Today in Kyle's time zone (YYYY-MM-DD): the latest Revocation date. */
  today: string;
}

function StatusLine({ authorization }: { authorization: AchAuthorizationView }) {
  const { missing, revocationDate } = authorization;
  const complete = missing.length === 0;
  return (
    <p className={`text-sm font-semibold ${complete ? "text-emerald-300" : "text-amber-200"}`}>
      {revocationDate ? "Revoked · " : ""}
      {complete
        ? "Complete"
        : `Missing: ${missing.map((kind) => slotLabels[kind].toLowerCase()).join(" and ")}`}
    </p>
  );
}

function RevocationDate({
  authorization,
  today,
}: {
  authorization: AchAuthorizationView;
  today: string;
}) {
  const saved = authorization.revocationDate ?? "";
  const [date, setDate] = useState(saved);
  const { busy, error, run } = useAdminAction();

  return (
    <div className="mt-5">
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs font-medium text-text-secondary">Revocation date</dt>
          <dd className="mt-1 text-white">{saved ? formatDay(saved) : "Active (not revoked)"}</dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-text-secondary">Keep both files until</dt>
          <dd className="mt-1 text-white">
            {authorization.keepUntil
              ? formatDay(authorization.keepUntil)
              : "Two years after it's revoked"}
          </dd>
        </div>
      </dl>
      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs font-medium text-text-secondary">
          Set Revocation date
          <input
            type="date"
            value={date}
            max={today}
            onChange={(event) => setDate(event.target.value)}
            className="rounded-lg border border-penn-blue bg-rich-black px-3 py-2 text-sm text-text-primary"
          />
        </label>
        <button
          type="button"
          onClick={() =>
            run(async () => {
              await callAdmin(
                `/api/admin/ach-authorizations/${authorization.id}`,
                "PATCH",
                "Unable to save the Revocation date.",
                { revocationDate: date || null },
              );
            })
          }
          disabled={busy || date === saved}
          className={quietButtonClass}
        >
          Save date
        </button>
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-red-300">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function AuthorizationCard({
  authorization,
  today,
  clientHasOpenLink,
  made,
  onMade,
}: {
  authorization: AchAuthorizationView;
  today: string;
  clientHasOpenLink: boolean;
  made: MadeLink | null;
  onMade: (made: MadeLink | null) => void;
}) {
  const { busy, error, run } = useAdminAction();
  const slotProps = { authorization, clientHasOpenLink, made, onMade };

  return (
    <li
      className="rounded-lg border border-penn-blue bg-rich-black/20 p-4 sm:p-5"
      data-testid="ach-authorization"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 className="font-semibold text-white">ACH authorization</h4>
          <p className="mt-1 text-sm text-text-secondary">
            Started {formatMoment(authorization.startedAt)}
          </p>
        </div>
        <StatusLine authorization={authorization} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <BankFileSlot kind="signed_form" {...slotProps} />
        <BankFileSlot kind="bank_document" {...slotProps} />
      </div>

      {authorization.deletedFiles.length > 0 ? (
        <ul className="mt-4 space-y-1 text-sm text-text-secondary">
          {authorization.deletedFiles.map((file) => (
            <li key={file.id} className="break-words">
              {slotLabels[file.kind]}: file deleted {formatMoment(file.deletedAt as string)}
            </li>
          ))}
        </ul>
      ) : null}

      <RevocationDate authorization={authorization} today={today} />

      {authorization.removable ? (
        <div className="mt-4">
          <button
            type="button"
            onClick={() =>
              run(async () => {
                await callAdmin(
                  `/api/admin/ach-authorizations/${authorization.id}`,
                  "DELETE",
                  "Unable to remove the ACH authorization.",
                );
              })
            }
            disabled={busy}
            className={quietButtonClass}
          >
            Remove
          </button>
          <p className="mt-2 text-xs text-text-secondary">
            Started by mistake? You can remove it until it has held a file. Its open link stops
            working.
          </p>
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
  authorizations,
  today,
}: BankDocumentsPanelProps) {
  const { busy, error, run } = useAdminAction();
  // One per client, like the open link itself: a new link on another ACH
  // authorization stops this one working, so it stops being shown.
  const [made, setMade] = useState<MadeLink | null>(null);
  // Its file arrived: forget the used link, or it would show again if that
  // file were deleted.
  const madeFor = authorizations?.find(({ id }) => id === made?.authorizationId);
  if (madeFor?.slots.bank_document) setMade(null);

  return (
    <div className="admin-panel p-6">
      <h3 className="text-xl font-semibold text-white">ACH authorizations</h3>
      <p className="mt-2 text-sm text-text-secondary">
        One for each bank account, holding the signed form and the voided check or direct deposit
        form together. Private to you; clients never see this tab. Robins requires keeping both
        files two years after the authorization is revoked.
      </p>
      {authorizations === null ? (
        <p role="alert" className="mt-5 text-sm text-red-300">
          Couldn&apos;t load this client&apos;s ACH authorizations. Reload the page to try again.
        </p>
      ) : (
        <>
          <button
            type="button"
            onClick={() =>
              run(async () => {
                await callAdmin(
                  `/api/admin/clients/${organizationId}/ach-authorizations`,
                  "POST",
                  "Unable to start the ACH authorization.",
                );
              })
            }
            disabled={busy}
            className={`mt-5 ${buttonClass}`}
          >
            Start ACH authorization
          </button>
          {error ? (
            <p role="alert" className="mt-3 text-sm text-red-300">
              {error}
            </p>
          ) : null}
          {authorizations.length === 0 ? (
            <p className="mt-6 text-sm text-text-secondary">No ACH authorizations yet.</p>
          ) : (
            <ul className="mt-6 space-y-4">
              {authorizations.map((authorization) => (
                <AuthorizationCard
                  key={authorization.id}
                  authorization={authorization}
                  today={today}
                  clientHasOpenLink={authorizations.some(({ openLink }) => openLink !== null)}
                  made={made?.authorizationId === authorization.id ? made : null}
                  onMade={setMade}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
