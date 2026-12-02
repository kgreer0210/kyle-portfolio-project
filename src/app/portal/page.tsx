import Link from "next/link";
import StatusBadge from "@/components/crm/StatusBadge";
import { activeTicketStatuses, formatDateTime } from "@/lib/crm";
import {
  requireClientUser,
  getPrimaryOrganizationMembership,
} from "@/lib/auth";
import type { TicketStatus } from "@/types/crm";

export default async function PortalDashboardPage() {
  const { supabase, user } = await requireClientUser();
  const membership = await getPrimaryOrganizationMembership(user.id, supabase);

  if (!membership?.organizations) {
    return (
      <main className="client-panel p-8">
        <h2 className="text-2xl font-semibold text-white">
          No organization found
        </h2>
        <p className="mt-4 max-w-2xl text-sm leading-7 text-text-secondary">
          Your account is active, but it is not yet tied to a client
          organization. Reach out to Kyle to finish the setup.
        </p>
      </main>
    );
  }

  const { data: openTicketsData, count: openTicketCount } = await supabase
    .from("tickets")
    .select("id, title, status, last_activity_at", { count: "exact" })
    .eq("organization_id", membership.organization_id)
    .in("status", activeTicketStatuses)
    .order("last_activity_at", { ascending: false })
    .limit(5);

  const openTickets = (openTicketsData || []) as Array<{
    id: string;
    title: string;
    status: TicketStatus;
    last_activity_at: string;
  }>;

  return (
    <main className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-blue-ncs">
            {membership.organizations.name}
          </p>
          <h1 className="mt-2 text-3xl font-semibold text-white">
            Your workspace
          </h1>
          <p className="mt-2 text-sm text-text-secondary">
            Your open support tickets, in one place.
          </p>
        </div>
        <Link href="/portal/tickets/new" className="client-primary">
          Get help
        </Link>
      </div>
      <section className="client-panel p-5 sm:p-6">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-white">
            Recent support
            <span className="ml-2 text-sm font-normal text-text-secondary">
              {openTicketCount || 0} open
            </span>
          </h2>
          <Link
            href="/portal/tickets"
            className="text-sm text-blue-ncs hover:text-white"
          >
            View all →
          </Link>
        </div>
        <div className="mt-4 divide-y divide-penn-blue">
          {openTickets.length === 0 ? (
            <p className="py-3 text-sm text-text-secondary">
              No open tickets. We’re here whenever you need help.
            </p>
          ) : (
            openTickets.map((ticket) => (
              <Link
                key={ticket.id}
                href={`/portal/tickets/${ticket.id}`}
                className="flex flex-wrap items-center justify-between gap-3 py-4"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-white">
                    {ticket.title}
                  </p>
                  <p className="mt-1 text-xs text-text-secondary">
                    {formatDateTime(ticket.last_activity_at)}
                  </p>
                </div>
                <StatusBadge status={ticket.status} />
              </Link>
            ))
          )}
        </div>
      </section>
    </main>
  );
}
