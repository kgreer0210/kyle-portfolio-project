import Link from "next/link";
import { notFound } from "next/navigation";
import PriorityBadge from "@/components/crm/PriorityBadge";
import StatusBadge from "@/components/crm/StatusBadge";
import ClientTicketChat from "@/components/crm/chat/ClientTicketChat";
import { formatCurrency, newTicketAttachmentsFailedMessage } from "@/lib/crm";
import { requireClientUser, getPrimaryOrganizationMembership } from "@/lib/auth";
import { loadTicketChat } from "@/lib/ticketChatData";

interface PortalTicketDetailPageProps {
  params: Promise<{
    ticketId: string;
  }>;
  searchParams: Promise<{ attachments?: string | string[] }>;
}

/**
 * One of the client's Tickets as a chat (#191): their messages on the
 * right, Kyle's on the left, and a reply box at the bottom. The timeline is
 * built on the server from public messages only; notes, AI triage,
 * delivery status and conversation texts are never loaded.
 */
export default async function PortalTicketDetailPage({ params, searchParams }: PortalTicketDetailPageProps) {
  const { ticketId } = await params;
  // Set by the new-ticket form when the Ticket saved but its files didn't.
  const attachmentsFailed = (await searchParams).attachments === "failed";
  const { supabase, user } = await requireClientUser();
  const membership = await getPrimaryOrganizationMembership(user.id, supabase);

  if (!membership?.organizations) {
    notFound();
  }

  // Scoped to the client's own organization: a Ticket that isn't theirs is
  // not found, and the chat is loaded only after this check.
  const { data: ticket, error: ticketError } = await supabase
    .from("tickets")
    .select("*")
    .eq("id", ticketId)
    .eq("organization_id", membership.organization_id)
    .maybeSingle();

  // A failed ticket read leaves `ticket` null, which would fall through to
  // notFound() and tell the client their ticket doesn't exist. Fail loudly
  // instead, and reserve notFound() for a query that succeeded and found nothing.
  if (ticketError) {
    console.error("Portal ticket error:", ticketError);
    throw new Error("Unable to load the ticket.", { cause: ticketError });
  }

  if (!ticket || ticket.organization_id !== membership.organization_id) {
    notFound();
  }

  const chat = await loadTicketChat(supabase, ticket, { audience: "client" });
  const cost =
    ticket.cost_amount !== null && ticket.cost_amount !== undefined ? formatCurrency(Number(ticket.cost_amount)) : null;

  const heading = (
    <div className="min-w-0 space-y-1.5">
      <Link href="/portal/tickets" className="text-sm text-text-secondary hover:text-white">
        ← Your support tickets
      </Link>
      <h1 className="text-lg font-semibold leading-6 text-white [overflow-wrap:anywhere]">{ticket.title}</h1>
      <p className="text-sm text-text-secondary">{ticket.type}</p>
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={ticket.status} />
        <PriorityBadge priority={ticket.priority || "normal"} />
        {ticket.out_of_scope ? (
          <span className="inline-flex rounded-full border border-amber-400/40 bg-amber-400/10 px-3 py-1 text-xs font-semibold uppercase tracking-[0.18em] text-amber-200">
            Change request, will be quoted
          </span>
        ) : null}
        {cost ? <span className="text-sm text-text-secondary">Cost for this work: {cost}</span> : null}
      </div>
    </div>
  );

  return (
    <main className="mx-auto max-w-3xl space-y-4">
      {attachmentsFailed ? (
        <p
          role="alert"
          className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
        >
          {newTicketAttachmentsFailedMessage}
        </p>
      ) : null}
      <ClientTicketChat ticketId={ticket.id} heading={heading} items={chat.items} />
    </main>
  );
}
