import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody, rowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { QUICK_REPLY_MAX_LENGTH } from "@/components/crm/chat/types";
import { conversationReplyNotSentReasons } from "@/lib/ticketDesk/desk";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

const bodySchema = z.object({
  requestId: rowId,
  body: z.string().trim().min(1).max(QUICK_REPLY_MAX_LENGTH),
});

/**
 * Kyle's quick reply in a client's text conversation (the Inbox): an SMS
 * from the Business number, no Ticket. A reply that can't go out answers
 * 422 with "Not sent" and the reason; there is no email fallback.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  let context;
  try {
    context = await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { organizationId } = await params;
  if (!isRowId(organizationId)) return jsonError("That client no longer exists.");
  const input = await parseJsonBody(request, bodySchema);
  if (!input) return jsonError(`Write a reply (up to ${QUICK_REPLY_MAX_LENGTH} characters).`);

  try {
    const result = await createProductionTicketDesk().replyInConversation({
      organizationId,
      author: { id: context.user.id, email: context.profile.email },
      body: input.body,
      requestId: input.requestId,
    });
    switch (result.status) {
      case "sent":
      case "duplicate":
        return NextResponse.json({ ok: true });
      case "not_sent":
        return NextResponse.json(
          { error: conversationReplyNotSentReasons[result.reason], reason: result.reason },
          { status: 422 },
        );
    }
  } catch (error) {
    console.error("Inbox reply route error:", errorSummary(error));
    return jsonError("Not sent: something went wrong on my side. Try again.", 500);
  }
}
