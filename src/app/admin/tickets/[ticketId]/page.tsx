import Link from "next/link";
import { notFound } from "next/navigation";
import PriorityBadge from "@/components/crm/PriorityBadge";
import StatusBadge from "@/components/crm/StatusBadge";
import TicketMetaForm from "@/components/crm/TicketMetaForm";
import TicketStatusForm from "@/components/crm/TicketStatusForm";
import TicketChat from "@/components/crm/chat/TicketChat";
import { billingTypeLabels, formatDateTime, ticketCategoryLabels } from "@/lib/crm";
import { requireAdminUser } from "@/lib/auth";
import { loadTicketChat } from "@/lib/ticketChatData";
import type { BillingType } from "@/types/crm";

interface AdminTicketDetailPageProps {
  params: Promise<{
    ticketId: string;
  }>;
}

const channelLabels = { text: "Text", portal: "Portal", email: "Email", logged: "Logged" } as const;

/**
 * One Ticket as a chat: only its messages (texts, portal and email) in one
 * timeline, internal notes and AI triage as private cards, and a reply box
 * (public reply or internal note) pinned at the bottom. Status, priority,
 * category, cost and the rest sit in a Details sheet on narrow screens and
 * in the right column on wide ones.
 */
export default async function AdminTicketDetailPage({ params }: AdminTicketDetailPageProps) {
  const { ticketId } = await params;
  const { supabase } = await requireAdminUser();

  const { data: ticket, error: ticketError } = await supabase
    .from("tickets")
    .select("*, organizations(name, billing_type)")
    .eq("id", ticketId)
    .maybeSingle();

  // A failed ticket read leaves `ticket` null, which would fall through to
  // notFound() and present a database failure as a missing ticket. Fail loudly
  // instead, and reserve notFound() for a query that succeeded and found nothing.
  if (ticketError) {
    console.error("Admin ticket error:", ticketError);
    throw new Error("Unable to load the ticket.", { cause: ticketError });
  }

  if (!ticket) {
    notFound();
  }

  const chat = await loadTicketChat(supabase, ticket, { audience: "admin" });
  const organization = ticket.organizations as { name?: string | null; billing_type?: BillingType | null } | null;
  const category = ticket.category
    ? ticketCategoryLabels[ticket.category as keyof typeof ticketCategoryLabels] || ticket.category
    : null;

  const heading = (
    <div className="min-w-0 space-y-1.5">
      <Link href="/admin/tickets" className="text-sm text-text-secondary hover:text-white">
        ← Ticket queue
      </Link>
      <h2 className="text-lg font-semibold leading-6 text-white [overflow-wrap:anywhere]">
        {ticket.number ? `#${ticket.number} ` : ""}
        {ticket.title}
      </h2>
      <p className="text-sm text-text-secondary">
        {organization?.name || "Unknown organization"}
        {" · "}
        {channelLabels[ticket.channel as keyof typeof channelLabels] ?? ticket.channel}
        {category ? ` · ${category}` : ""}
      </p>
      <div className="flex flex-wrap gap-2">
        <StatusBadge status={ticket.status} />
        <PriorityBadge priority={ticket.priority || "normal"} />
      </div>
    </div>
  );

  const details = (
    <>
      <section className="admin-panel p-5">
        <h3 className="text-lg font-semibold text-white">Update status</h3>
        <div className="mt-4">
          <TicketStatusForm ticketId={ticket.id} currentStatus={ticket.status} />
        </div>
      </section>

      <section className="admin-panel p-5">
        <h3 className="text-lg font-semibold text-white">Ticket details</h3>
        <dl className="mt-3 space-y-1 text-sm text-text-secondary">
          <div>
            <dt className="inline">Opened: </dt>
            <dd className="inline">{formatDateTime(ticket.created_at)}</dd>
          </div>
          <div>
            <dt className="inline">Billing: </dt>
            <dd className="inline">
              {organization?.billing_type ? billingTypeLabels[organization.billing_type] : "not set"}
            </dd>
          </div>
          {ticket.ai_triaged_at ? (
            <div>
              <dt className="inline">AI triaged: </dt>
              <dd className="inline">{formatDateTime(ticket.ai_triaged_at)}</dd>
            </div>
          ) : null}
        </dl>
        <div className="mt-5">
          <TicketMetaForm
            ticketId={ticket.id}
            currentPriority={ticket.priority || "normal"}
            currentCategory={ticket.category || null}
            currentCost={ticket.cost_amount ?? null}
            currentOutOfScope={Boolean(ticket.out_of_scope)}
          />
        </div>
      </section>
    </>
  );

  return (
    <main>
      <TicketChat
        ticketId={ticket.id}
        organizationId={ticket.organization_id}
        heading={heading}
        items={chat.items}
        destination={chat.destination!}
        details={details}
      />
    </main>
  );
}
