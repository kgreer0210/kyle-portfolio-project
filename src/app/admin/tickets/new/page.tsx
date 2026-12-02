import type { Metadata } from "next";
import Link from "next/link";
import LoggedTicketForm from "@/components/crm/LoggedTicketForm";
import { requireAdminUser } from "@/lib/auth";
import { listQuickAddClients } from "@/lib/loggedTicketClients";
import { sharedTextFromParams } from "@/lib/loggedTicketSuggestion";

export const metadata: Metadata = { title: "Log a ticket" };

type ShareParams = { title?: string | string[]; text?: string | string[]; url?: string | string[] };

/**
 * Quick-add: log a text a client sent to Kyle's personal phone as a silent
 * Logged ticket. Android's share sheet opens this page (the web-app
 * manifest's share_target) with the shared text in the query string; Kyle
 * can also open it directly and paste.
 */
export default async function LogTicketPage({
  searchParams,
}: {
  searchParams: Promise<ShareParams>;
}) {
  const sharedText = sharedTextFromParams(await searchParams);
  const { supabase } = await requireAdminUser();
  const clients = await listQuickAddClients(supabase);

  return (
    <main className="mx-auto max-w-2xl space-y-6">
      <div>
        <Link href="/admin/tickets" className="text-sm text-text-secondary hover:text-white">
          ← Tickets
        </Link>
        <h2 className="mt-3 text-3xl font-semibold text-white">Log a ticket</h2>
        <p className="mt-2 text-sm leading-6 text-text-secondary">
          For a request a client texted to your personal phone. It shows in their portal history,
          but they never get a message about it.
        </p>
      </div>
      <div className="admin-panel p-5 sm:p-6">
        <LoggedTicketForm
          clients={clients.map(({ id, name }) => ({ id, name }))}
          initialText={sharedText}
        />
      </div>
    </main>
  );
}
