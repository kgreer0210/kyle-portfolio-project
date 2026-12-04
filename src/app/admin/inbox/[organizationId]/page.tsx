import type { Metadata } from "next";
import { notFound } from "next/navigation";
import InboxConversationChat from "@/components/crm/chat/InboxConversationChat";
import { requireAdminUser } from "@/lib/auth";
import { inboxChatTimeline, textDestinationLabel } from "@/lib/chatTimeline";
import { loadInboxConversation } from "@/lib/inbox";

export const metadata: Metadata = { title: "Text conversation" };

interface ConversationPageProps {
  params: Promise<{ organizationId: string }>;
}

/**
 * One client's text conversation, as a full-screen chat: every
 * Business-number text to and from them, newest at the bottom. Kyle replies
 * by text from here (no Ticket) and clears pending texts with No reply
 * needed. Admin-only (RLS).
 */
export default async function ConversationPage({ params }: ConversationPageProps) {
  const { organizationId } = await params;
  const { supabase } = await requireAdminUser();
  const conversation = await loadInboxConversation(supabase, organizationId);
  if (!conversation) notFound();

  const pendingCount = conversation.texts.filter((text) => text.pendingState === "pending").length;
  return (
    <main className="mx-auto max-w-3xl">
      <InboxConversationChat
        organizationId={conversation.organizationId}
        organizationName={conversation.organizationName}
        items={inboxChatTimeline(conversation, new Date())}
        pendingGroupId={conversation.pendingGroupId}
        pendingCount={pendingCount}
        sendLabel={conversation.replyNumber ? textDestinationLabel(conversation.replyNumber) : "Text client"}
        disabledReason={
          conversation.replyNumber
            ? null
            : "Nobody to text: the number that last texted me isn't saved to this client."
        }
      />
    </main>
  );
}
