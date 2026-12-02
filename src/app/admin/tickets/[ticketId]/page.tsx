import Link from "next/link";
import { notFound } from "next/navigation";
import AttachmentChip from "@/components/crm/AttachmentChip";
import PriorityBadge from "@/components/crm/PriorityBadge";
import StatusBadge from "@/components/crm/StatusBadge";
import TicketMetaForm from "@/components/crm/TicketMetaForm";
import TicketReplyForm from "@/components/crm/TicketReplyForm";
import TicketStatusForm from "@/components/crm/TicketStatusForm";
import { textMessageAuthorName } from "@/lib/ticket-authors";
import { createSignedAttachmentUrls } from "@/lib/ticket-attachments";
import {
  billingTypeLabels,
  formatDateTime,
  ticketCategoryLabels,
} from "@/lib/crm";
import { requireAdminUser } from "@/lib/auth";
import type { BillingType } from "@/types/crm";

interface AdminTicketDetailPageProps {
  params: Promise<{
    ticketId: string;
  }>;
}

export default async function AdminTicketDetailPage({
  params,
}: AdminTicketDetailPageProps) {
  const { ticketId } = await params;
  const { supabase } = await requireAdminUser();

  const [
    { data: ticket, error: ticketError },
    { data: messages, error: messagesError },
    { data: attachments, error: attachmentsError },
  ] = await Promise.all([
    supabase
      .from("tickets")
      .select(
        "*, organizations(name, billing_type), profiles:created_by(full_name, email)",
      )
      .eq("id", ticketId)
      .maybeSingle(),
    supabase
      .from("ticket_messages")
      .select(
        "id, body, visibility, is_system, channel, created_at, profiles:author_id(full_name, email)",
      )
      .eq("ticket_id", ticketId)
      .order("created_at", { ascending: true }),
    supabase
      .from("ticket_attachments")
      .select("id, storage_path, file_name, file_size, message_id")
      .eq("ticket_id", ticketId)
      .order("created_at", { ascending: true }),
  ]);

  // A failed ticket read leaves `ticket` null, which would fall through to
  // notFound() and present a database failure as a missing ticket. Fail loudly
  // instead, and reserve notFound() for a query that succeeded and found nothing.
  if (ticketError) {
    console.error("Admin ticket error:", ticketError);
    throw new Error("Unable to load the ticket.", { cause: ticketError });
  }

  // Messages and attachments are degraded gracefully by comparison - the ticket
  // itself still renders - but an empty thread must not pass for "no replies yet".
  if (messagesError) {
    console.error("Admin ticket messages error:", messagesError);
  }

  if (attachmentsError) {
    console.error("Admin ticket attachments error:", attachmentsError);
  }

  if (!ticket) {
    notFound();
  }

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
    <main className="space-y-5">
      <Link
        href="/admin/tickets"
        className="inline-flex text-sm text-text-secondary hover:text-white"
      >
        ← Ticket queue
      </Link>
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_320px]">
        <section className="min-w-0 space-y-5">
          <div className="admin-panel p-6 md:p-8">
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
              <div>
                <p className="text-xs font-medium text-blue-ncs">
                  {ticket.type}
                  {ticket.category
                    ? ` · ${ticketCategoryLabels[ticket.category as keyof typeof ticketCategoryLabels] || ticket.category}`
                    : ""}
                </p>
                <h2 className="mt-2 text-3xl font-semibold text-white">
                  {ticket.title}
                </h2>
                <p className="mt-3 text-sm leading-7 text-text-secondary">
                  {(ticket.organizations as { name?: string | null } | null)
                    ?.name || "Unknown organization"}
                </p>
              </div>
              <div className="flex flex-col items-start gap-2 md:items-end">
                <StatusBadge status={ticket.status} />
                <PriorityBadge priority={ticket.priority || "normal"} />
              </div>
            </div>

            {ticket.channel === "logged" ? (
              <p className="mt-5 rounded-lg border border-penn-blue px-4 py-3 text-sm leading-6 text-text-secondary">
                Logged ticket: the client never gets a message about it. Public
                replies show in their portal history but aren&apos;t sent.
              </p>
            ) : null}

            <div className="mt-6 rounded-lg border border-penn-blue bg-rich-black/40 p-5">
              <p className="whitespace-pre-wrap text-sm leading-7 text-text-primary">
                {ticket.description}
              </p>
              <p className="mt-4 text-xs font-medium text-text-secondary">
                Opened {formatDateTime(ticket.created_at)}
              </p>
            </div>

            {rootAttachments.length > 0 ? (
              <div className="mt-5 flex flex-wrap gap-3">
                {rootAttachments.map((attachment) => (
                  <AttachmentChip key={attachment.id} attachment={attachment} />
                ))}
              </div>
            ) : null}
          </div>

          <div className="space-y-4">
            {(messages || []).map((message) => {
              const author = (
                message as {
                  profiles?: {
                    full_name?: string | null;
                    email?: string | null;
                  } | null;
                }
              ).profiles;
              const inlineAttachments = signedAttachments.filter(
                (attachment) => attachment.message_id === message.id,
              );

              return (
                <div key={message.id} className="admin-panel p-6">
                  <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                    <div>
                      <p className="font-semibold text-white">
                        {author?.full_name ||
                          author?.email ||
                          (message.is_system
                            ? "AI triage"
                            : message.channel === "text"
                              ? textMessageAuthorName
                              : "Unknown author")}
                      </p>
                      <p className="text-xs font-medium text-text-secondary">
                        {message.is_system ? "system" : message.visibility}
                      </p>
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
          <div className="admin-panel p-6">
            <h3 className="text-xl font-semibold text-white">
              Reply or add note
            </h3>
            <div className="mt-5">
              <TicketReplyForm
                ticketId={ticket.id}
                allowInternalNote={true}
                allowAiDraft={true}
              />
            </div>
          </div>
        </section>

        <aside className="min-w-0 space-y-5">
          <div className="admin-panel p-6">
            <h3 className="text-xl font-semibold text-white">Update status</h3>
            <div className="mt-5">
              <TicketStatusForm
                ticketId={ticket.id}
                currentStatus={ticket.status}
              />
            </div>
          </div>

          <div className="admin-panel p-6">
            <h3 className="text-xl font-semibold text-white">Ticket details</h3>
            <p className="mt-2 text-xs font-medium text-text-secondary">
              {(
                ticket.organizations as {
                  billing_type?: BillingType | null;
                } | null
              )?.billing_type
                ? `Billing: ${billingTypeLabels[(ticket.organizations as { billing_type: BillingType }).billing_type]}`
                : "Billing: not set"}
              {ticket.ai_triaged_at
                ? ` · AI triaged ${formatDateTime(ticket.ai_triaged_at)}`
                : ""}
            </p>
            <details className="mt-5">
              <summary className="cursor-pointer text-sm font-medium text-blue-ncs">
                Edit ticket details
              </summary>
              <div className="mt-4">
                <TicketMetaForm
                  ticketId={ticket.id}
                  currentPriority={ticket.priority || "normal"}
                  currentCategory={ticket.category || null}
                  currentCost={ticket.cost_amount ?? null}
                  currentOutOfScope={Boolean(ticket.out_of_scope)}
                />
              </div>
            </details>
          </div>
        </aside>
      </div>
    </main>
  );
}
