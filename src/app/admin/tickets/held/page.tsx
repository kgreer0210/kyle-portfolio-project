import type { Metadata } from "next";
import Link from "next/link";
import { formatDateTime } from "@/lib/crm";
import { requireAdminUser } from "@/lib/auth";
import { listHeldConversations, type HeldConversationView } from "@/lib/heldTextsAdmin";
import HeldTextActions from "./HeldTextActions";

export const metadata: Metadata = { title: "Held texts" };

const stateLabels: Record<HeldConversationView["state"], string> = {
  held: "Waiting on me",
  approved: "Approved",
  answered: "Answered",
  ignored: "Ignored",
};

/**
 * Held texts (ADR-0003): a saved client's texts that would have opened a new
 * Ticket, waiting for my decision. Open ones come first, with Approve and
 * Ignore; settled ones stay for the record. Admin-only (RLS).
 */
export default async function HeldTextsPage() {
  const { supabase } = await requireAdminUser();
  const conversations = await listHeldConversations(supabase);

  return (
    <main className="mx-auto max-w-4xl space-y-6">
      <div>
        <Link href="/admin/tickets" className="text-sm text-text-secondary hover:text-white">
          ← Tickets
        </Link>
        <h2 className="mt-3 text-3xl font-semibold text-white">Held texts</h2>
        <p className="mt-2 text-sm leading-6 text-text-secondary">
          Client texts that would have opened a new ticket. Approve one to make it a ticket and send
          the client my acknowledgement, or ignore it. I can also reply #ok or IGNORE to its alert.
        </p>
      </div>

      {conversations.length === 0 ? (
        <div className="admin-panel p-8 text-sm text-text-secondary">No held texts.</div>
      ) : (
        <ul className="space-y-4">
          {conversations.map((conversation) => (
            <li key={conversation.id} className="admin-panel p-5 sm:p-6">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-semibold text-white">
                  {conversation.label} · {conversation.clientName}
                </p>
                <p className="text-xs text-text-secondary">
                  {stateLabels[conversation.state]}
                  {conversation.settledAt ? ` · ${formatDateTime(conversation.settledAt)}` : ""}
                  {conversation.ticketId ? (
                    <>
                      {" · "}
                      <Link
                        href={`/admin/tickets/${conversation.ticketId}`}
                        className="text-blue-ncs hover:text-white"
                      >
                        Open ticket
                      </Link>
                    </>
                  ) : null}
                </p>
              </div>

              <ol className="mt-3 space-y-3">
                {conversation.texts.map((text) => (
                  <li key={text.id}>
                    <p className="text-xs text-text-secondary">
                      {text.fromNumber} · {formatDateTime(text.receivedAt)}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-6 text-text-primary">
                      {text.body}
                    </p>
                  </li>
                ))}
              </ol>

              {conversation.answers.length > 0 ? (
                <ol className="mt-3 space-y-3 border-l-2 border-blue-ncs pl-4">
                  {conversation.answers.map((answer) => (
                    <li key={answer.id}>
                      <p className="text-xs text-text-secondary">
                        My answer · {formatDateTime(answer.answeredAt)}
                      </p>
                      <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-6 text-text-primary">
                        {answer.body}
                      </p>
                    </li>
                  ))}
                </ol>
              ) : null}

              {conversation.open ? (
                <HeldTextActions heldConversationId={conversation.id} label={conversation.label} />
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
