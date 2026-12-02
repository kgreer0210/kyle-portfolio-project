import type { Metadata } from "next";
import Link from "next/link";
import LoggedTicketForm from "@/components/crm/LoggedTicketForm";
import { requireAdminUser } from "@/lib/auth";
import { listQuickAddClients } from "@/lib/loggedTicketClients";
import { cookies } from "next/headers";
import { unpackSharedText } from "@/lib/sharedTextHandoff";

export const metadata: Metadata = { title: "Log a ticket" };

type ShareParams = { share?: string | string[] };

/**
 * Quick-add: log a text a client sent to Kyle's personal phone as a silent
 * Logged ticket. Android's share sheet opens this page through the web-app
 * manifest's POST share_target: the URL carries only an opaque `share`
 * reference, and the text comes from short-lived cookies
 * (src/lib/sharedTextHandoff.ts). Kyle can also open it directly and paste.
 */
export default async function LogTicketPage({
  searchParams,
}: {
  searchParams: Promise<ShareParams>;
}) {
  const { supabase } = await requireAdminUser();
  const { share } = await searchParams;
  const cookieStore = await cookies();
  const shared = unpackSharedText(
    typeof share === "string" ? share : undefined,
    (name) => cookieStore.get(name)?.value,
    new Date(),
  );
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
      {shared?.truncated ? (
        <p className="admin-panel p-4 text-sm leading-6 text-text-secondary">
          The shared text was long, so only the start came through. Paste the rest below.
        </p>
      ) : null}
      <div className="admin-panel p-5 sm:p-6">
        <LoggedTicketForm
          clients={clients.map(({ id, name }) => ({ id, name }))}
          initialText={shared?.text ?? ""}
        />
      </div>
    </main>
  );
}
