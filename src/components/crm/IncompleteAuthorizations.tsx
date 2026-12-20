import Link from "next/link";
import { slotLabels } from "@/components/crm/slotLabels";
import type { IncompleteAuthorization } from "@/lib/bankDocuments/service";

/**
 * Overview's list of active ACH authorizations still missing a file.
 * Nothing at all when none are; null means they couldn't be loaded.
 */
export default function IncompleteAuthorizations({
  authorizations,
}: {
  authorizations: IncompleteAuthorization[] | null;
}) {
  if (authorizations?.length === 0) return null;
  return (
    <section className="admin-panel p-6" data-testid="incomplete-ach-authorizations">
      <h2 className="text-xl font-semibold text-white">ACH authorizations missing a file</h2>
      {authorizations === null ? (
        <p role="alert" className="mt-3 text-sm text-red-300">
          Couldn&apos;t load ACH authorizations. Reload the page to try again.
        </p>
      ) : (
        <ul className="mt-5 space-y-3">
          {authorizations.map((authorization) => (
            <li key={authorization.id}>
              <Link
                href={`/admin/clients/${authorization.organizationId}?tab=bank-documents`}
                className="block rounded-lg border border-penn-blue bg-rich-black/40 p-4 transition hover:border-blue-ncs"
              >
                <p className="break-words font-semibold text-white">
                  {authorization.organizationName}
                </p>
                <p className="mt-1 text-sm text-text-secondary">
                  {authorization.missing.map((kind) => `${slotLabels[kind]} missing`).join(" · ")}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
