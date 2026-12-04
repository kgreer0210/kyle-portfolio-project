import type { Metadata } from "next";
import Link from "next/link";
import { requireAdminUser } from "@/lib/auth";
import { formatDateTime } from "@/lib/crm";
import { listInboxClients } from "@/lib/inbox";

export const metadata: Metadata = { title: "Inbox" };

/**
 * The Inbox: every client who texted the Business number, latest text
 * first, with how many Pending texts each has. Admin-only (RLS).
 */
export default async function InboxPage() {
  const { supabase } = await requireAdminUser();
  const clients = await listInboxClients(supabase);

  return (
    <main className="mx-auto max-w-4xl space-y-6">
      <div>
        <h2 className="text-3xl font-semibold text-white">Inbox</h2>
        <p className="mt-2 text-sm leading-6 text-text-secondary">
          Every text to the Business number, one conversation per client. Texts that don&apos;t
          belong to an open ticket wait here as pending.
        </p>
      </div>

      {clients.length === 0 ? (
        <div className="admin-panel p-8 text-sm text-text-secondary">No texts yet.</div>
      ) : (
        <ul className="space-y-3">
          {clients.map((client) => (
            <li key={client.organizationId} className="min-w-0">
              <Link
                href={`/admin/inbox/${encodeURIComponent(client.organizationId)}`}
                className="admin-panel flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 p-4 transition hover:bg-white/5 sm:p-5"
              >
                <span className="min-w-0 flex-1 truncate font-semibold text-white">
                  {client.organizationName}
                </span>
                <span className="flex shrink-0 items-center gap-3">
                  {client.pendingCount > 0 ? (
                    <span className="rounded-full bg-blue-ncs/20 px-2.5 py-0.5 text-xs font-semibold text-white">
                      {client.pendingCount} pending
                    </span>
                  ) : null}
                  <span className="text-xs text-text-secondary">
                    {formatDateTime(client.lastMessageAt)}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
