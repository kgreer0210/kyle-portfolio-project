import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdminUser } from "@/lib/auth";
import { formatDateTime } from "@/lib/crm";
import { loadInboxConversation } from "@/lib/inbox";

export const metadata: Metadata = { title: "Text conversation" };

interface ConversationPageProps {
  params: Promise<{ organizationId: string }>;
}

/**
 * One client's text conversation: every Business-number text from them,
 * oldest first. Pending texts are marked; a text that joined a Ticket links
 * to it. Admin-only (RLS). A simple list for now: the chat view, replies and
 * pending actions come later.
 */
export default async function ConversationPage({ params }: ConversationPageProps) {
  const { organizationId } = await params;
  const { supabase } = await requireAdminUser();
  const conversation = await loadInboxConversation(supabase, organizationId);
  if (!conversation) notFound();

  return (
    <main className="mx-auto max-w-3xl space-y-6">
      <div>
        <Link href="/admin/inbox" className="text-sm text-text-secondary hover:text-white">
          ← Inbox
        </Link>
        <h2 className="mt-3 break-words text-3xl font-semibold text-white">
          {conversation.organizationName}
        </h2>
      </div>

      {conversation.texts.length === 0 ? (
        <div className="admin-panel p-8 text-sm text-text-secondary">No texts yet.</div>
      ) : (
        <ol className="space-y-3">
          {conversation.texts.map((text) => (
            <li
              key={text.id}
              className={`admin-panel min-w-0 p-4 sm:p-5 ${text.pendingState === "pending" ? "border-blue-ncs" : ""}`}
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
                <span>{text.direction === "in" ? (text.fromNumber ?? "Client") : "You"}</span>
                <span>{formatDateTime(text.createdAt)}</span>
                {text.pendingState === "pending" ? (
                  <span className="rounded-full bg-blue-ncs/20 px-2 py-0.5 font-semibold text-white">
                    Pending
                  </span>
                ) : null}
                {text.ticket ? (
                  <Link
                    href={`/admin/tickets/${encodeURIComponent(text.ticket.id)}`}
                    className="rounded-full border border-penn-blue px-2 py-0.5 font-semibold text-white hover:bg-white/5"
                  >
                    #{text.ticket.number}
                  </Link>
                ) : null}
              </div>
              <p data-part="text-body" className="mt-2 whitespace-pre-wrap text-base leading-6 text-text-primary [overflow-wrap:anywhere]">
                {text.body}
              </p>
            </li>
          ))}
        </ol>
      )}
    </main>
  );
}
