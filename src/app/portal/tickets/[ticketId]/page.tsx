import Link from "next/link";
import { notFound } from "next/navigation";
import AttachmentChip from "@/components/crm/AttachmentChip";
import PriorityBadge from "@/components/crm/PriorityBadge";
import StatusBadge from "@/components/crm/StatusBadge";
import TicketReplyForm from "@/components/crm/TicketReplyForm";
import { createSignedAttachmentUrls } from "@/lib/ticket-attachments";
import {
  formatCurrency,
  formatDateTime,
  newTicketAttachmentsFailedMessage,
} from "@/lib/crm";
import {
  requireClientUser,
  getPrimaryOrganizationMembership,
} from "@/lib/auth";
import {
  getTicketAuthorLabel,
  resolveTicketAuthorNames,
} from "@/lib/ticket-authors";

interface PortalTicketDetailPageProps {
  params: Promise<{
    ticketId: string;
  }>;
  searchParams: Promise<{ attachments?: string | string[] }>;
}

export default async function PortalTicketDetailPage({
  params,
  searchParams,
}: PortalTicketDetailPageProps) {
  const { ticketId } = await params;
  // Set by the new-ticket form when the Ticket saved but its files didn't.
  const attachmentsFailed = (await searchParams).attachments === "failed";
  const { supabase, user } = await requireClientUser();
  const membership = await getPrimaryOrganizationMembership(user.id, supabase);

  if (!membership?.organizations) {
    notFound();
  }

  const [
    { data: ticket, error: ticketError },
    { data: messages, error: messagesError },
    { data: attachments, error: attachmentsError },
  ] = await Promise.all([
    supabase
      .from("tickets")
      .select("*, profiles:created_by(full_name, email)")
      .eq("id", ticketId)
      .eq("organization_id", membership.organization_id)
      .maybeSingle(),
    supabase
      .from("ticket_messages")
      .select("id, body, visibility, is_system, channel, created_at, author_id")
      .eq("ticket_id", ticketId)
      .order("created_at", { ascending: true }),
    supabase
      .from("ticket_attachments")
      .select("id, storage_path, file_name, file_size, message_id")
      .eq("ticket_id", ticketId)
      .order("created_at", { ascending: true }),
  ]);

  // A failed ticket read leaves `ticket` null, which would fall through to
  // notFound() and tell the client their ticket doesn't exist. Fail loudly
  // instead, and reserve notFound() for a query that succeeded and found nothing.
  if (ticketError) {
    console.error("Portal ticket error:", ticketError);
    throw new Error("Unable to load the ticket.", { cause: ticketError });
  }

  // Messages and attachments are degraded gracefully by comparison - the ticket
  // itself still renders - but an empty thread must not pass for "no replies yet".
  if (messagesError) {
    console.error("Portal ticket messages error:", messagesError);
  }

  if (attachmentsError) {
    console.error("Portal ticket attachments error:", attachmentsError);
  }

  if (!ticket) {
    notFound();
  }

  const authorNames = await resolveTicketAuthorNames(
    (messages || []).map((message) => message.author_id),
  );

  const signedAttachments = await createSignedAttachmentUrls(
    (attachments || []) as Array<{
      id: string;
      storage_path: string;
      file_name: string;
      file_size?: number | null;
      message_id?: string | null;
    }>,
  );

  const rootAttachments = signedAttachments.filter((item) => !item.message_id);

  return (
    <main className="mx-auto max-w-3xl space-y-6">
      <Link
        href="/portal/tickets"
        className="inline-flex text-sm text-text-secondary hover:text-white"
      >
        ← Your support tickets
      </Link>
      {attachmentsFailed ? (
        <p
          role="alert"
          className="rounded-2xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
        >
          {newTicketAttachmentsFailedMessage}
        </p>
      ) : null}
      <section className="space-y-6">
        <div className="client-panel p-6 md:p-8">
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div>
              <p className="text-xs font-medium text-blue-ncs">{ticket.type}</p>
              <h1 className="mt-2 text-2xl font-semibold text-white sm:text-3xl">
                {ticket.title}
              </h1>
            </div>
            <div className="flex flex-col items-start gap-2 md:items-end">
              <StatusBadge status={ticket.status} />
              <PriorityBadge priority={ticket.priority || "normal"} />
              {ticket.out_of_scope ? (
                <span className="inline-flex rounded-full border border-amber-400/40 bg-amber-400/10 px-3 py-1 text-xs font-semibold uppercase tracking-[0.18em] text-amber-200">
                  Change request, will be quoted
                </span>
              ) : null}
            </div>
          </div>

          <div className="mt-6 rounded-lg border border-penn-blue bg-rich-black/40 p-5">
            <p className="whitespace-pre-wrap text-sm leading-7 text-text-primary">
              {ticket.description}
            </p>
            <p className="mt-4 text-xs font-medium text-text-secondary">
              Opened {formatDateTime(ticket.created_at)}
            </p>
          </div>

          {ticket.cost_amount !== null && ticket.cost_amount !== undefined ? (
            <div className="mt-5 rounded-lg border border-penn-blue bg-rich-black/40 p-5">
              <p className="text-xs font-medium text-text-secondary">
                Cost for this work
              </p>
              <p className="mt-2 text-2xl font-semibold text-white">
                {formatCurrency(Number(ticket.cost_amount))}
              </p>
            </div>
          ) : null}

          {rootAttachments.length > 0 ? (
            <div className="mt-5 flex flex-wrap gap-3">
              {rootAttachments.map((attachment) => (
                <AttachmentChip key={attachment.id} attachment={attachment} />
              ))}
            </div>
          ) : null}
        </div>

        <div className="space-y-4">
          {(messages || [])
            .filter((message) => message.visibility === "public")
            .map((message) => {
              const authorLabel = getTicketAuthorLabel({
                authorId: message.author_id,
                isSystem: message.is_system,
                channel: message.channel,
                names: authorNames,
              });
              const inlineAttachments = signedAttachments.filter(
                (attachment) => attachment.message_id === message.id,
              );

              return (
                <div key={message.id} className="client-panel p-6">
                  <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                    <div>
                      <p className="font-semibold text-white">{authorLabel}</p>
                    </div>
                    <p className="text-sm text-text-secondary">
                      {formatDateTime(message.created_at)}
                    </p>
                  </div>
                  <p className="mt-4 whitespace-pre-wrap text-sm leading-7 text-text-primary">
                    {message.body}
                  </p>
                  {inlineAttachments.length > 0 ? (
                    <div className="mt-4 flex flex-wrap gap-3">
                      {inlineAttachments.map((attachment) => (
                        <AttachmentChip
                          key={attachment.id}
                          attachment={attachment}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
        </div>
      </section>

      <section className="client-panel p-5 sm:p-6">
        <h2 className="text-lg font-semibold text-white">Reply to Kyle</h2>
        <div className="mt-5">
          <TicketReplyForm ticketId={ticket.id} />
        </div>
      </section>
    </main>
  );
}
