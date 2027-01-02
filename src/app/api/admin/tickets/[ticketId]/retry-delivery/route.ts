import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody, rowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { errorSummary } from "@/lib/safeError";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";

interface RouteParams {
  params: Promise<{ ticketId: string }>;
}

const bodySchema = z.object({ messageId: rowId });

/**
 * Try again on one of Kyle's Ticket replies that didn't reach the client
 * (a refused email, a failed recipient lookup). The desk delivers the saved
 * reply again; a double-submit sends once.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  let context;
  try {
    context = await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { ticketId } = await params;
  if (!isRowId(ticketId)) return jsonError("That ticket no longer exists.");
  const input = await parseJsonBody(request, bodySchema);
  if (!input) return jsonError("Invalid request body.");

  try {
    const result = await createProductionTicketDesk().retryReplyDelivery({
      ticketId,
      messageId: input.messageId,
      author: { id: context.user.id, email: context.profile.email },
    });
    switch (result.status) {
      case "sent":
        return NextResponse.json({ ok: true });
      case "failed":
        return jsonError("That reply still couldn't be delivered. Try again in a moment.", 422);
      case "no_recipients":
        return jsonError("Not sent: there's no number or email left to reach this client at.", 422);
      case "in_flight":
        return jsonError("Still sending this reply. Refresh in a moment to see how it went.", 409);
      case "not_retryable":
        return jsonError("There's nothing to try again for that reply.", 409);
      case "not_found":
        return jsonError("I couldn't find that reply.", 404);
    }
  } catch (error) {
    console.error("Reply delivery retry route error:", errorSummary(error));
    return jsonError("Something went wrong on my side. Refresh to check the reply before trying again.", 500);
  }
}
