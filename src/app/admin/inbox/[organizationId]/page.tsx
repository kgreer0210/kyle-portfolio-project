import type { Metadata } from "next";
import { notFound } from "next/navigation";
import InboxConversationChat from "@/components/crm/chat/InboxConversationChat";
import { isRowId } from "@/lib/adminRouteInput";
import { requireAdminUser } from "@/lib/auth";
import { inboxChatTimeline, textDestinationLabel } from "@/lib/chatTimeline";
import { listClientTicketOptions, loadInboxConversation } from "@/lib/inbox";

export const metadata: Metadata = { title: "Text conversation" };

interface ConversationPageProps {
  params: Promise<{ organizationId: string }>;
}

/**
 * One client's text conversation, as a full-screen chat: every
 * Business-number text to and from them, newest at the bottom. Kyle replies
 * by text from here (no Ticket), converts the latest texts (or an earlier
 * group still in no Ticket) to a Ticket or adds them to one of the client's
 * Tickets, and clears pending texts with No reply needed. Admin-only (RLS).
 */
export default async function ConversationPage({ params }: ConversationPageProps) {
  const { organizationId } = await params;
  const { supabase } = await requireAdminUser();
  // Not a client ID at all: nothing to read.
  if (!isRowId(organizationId)) notFound();
  const [conversation, tickets] = await Promise.all([
    loadInboxConversation(supabase, organizationId),
    listClientTicketOptions(supabase, organizationId),
  ]);
  if (!conversation) notFound();

  return (
    <main className="mx-auto max-w-3xl">
      <InboxConversationChat
        organizationId={conversation.organizationId}
        organizationName={conversation.organizationName}
        items={inboxChatTimeline(conversation, new Date())}
        group={conversation.openGroup}
        earlierGroups={conversation.earlierGroups}
        tickets={tickets}
        sendLabel={conversation.replyNumber ? textDestinationLabel(conversation.replyNumber) : "Text client"}
        replyNumber={conversation.replyNumber}
        seen={conversation.seen}
        disabledReason={
          conversation.replyNumber
            ? null
            : "Nobody to text: the number that last texted me isn't saved to this client."
        }
      />
    </main>
  );
}
