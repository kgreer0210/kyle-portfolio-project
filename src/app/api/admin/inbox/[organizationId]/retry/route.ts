import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody, rowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { conversationReplyHeldMessages, conversationReplyNotSentReasons } from "@/lib/ticketDesk/desk";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

const bodySchema = z.object({ conversationMessageId: rowId });

/**
 * Try again on one of the client's outbound texts that Twilio reported
 * failed or undelivered: the desk sends it as a new text. A double-submit
 * sends once (409 while the first is still going out or its outcome is
 * unknown). A retry that can't go out answers 422 with "Not sent" and the
 * reason; there is no email fallback. The Inbox and the Ticket page both
 * use it.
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
  if (!input) return jsonError("Invalid request body.");

  try {
    const result = await createProductionTicketDesk().retryText({
      organizationId,
      conversationMessageId: input.conversationMessageId,
      author: { id: context.user.id, email: context.profile.email },
    });
    switch (result.status) {
      case "sent":
      case "duplicate":
        return NextResponse.json({ ok: true });
      case "in_flight":
      case "unknown":
      case "conflict":
      case "number_changed":
      case "stale_view":
        // A repeat whose retry is still going out or unknown: nothing new was sent.
        return NextResponse.json(
          { error: conversationReplyHeldMessages[result.status], reason: result.status },
          { status: 409 },
        );
      case "not_sent":
        return NextResponse.json(
          { error: conversationReplyNotSentReasons[result.reason], reason: result.reason },
          { status: 422 },
        );
      case "not_retryable":
        return jsonError("That text didn't fail, so there's nothing to try again.", 409);
      case "not_found":
        return jsonError("I couldn't find that text.", 404);
    }
  } catch (error) {
    console.error("Inbox retry route error:", errorSummary(error));
    return jsonError("Not sent: something went wrong on my side. Try again.", 500);
  }
}
