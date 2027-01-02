import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody, rowId, seenTexts } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { staleTextsMessage } from "@/lib/ticketDesk/desk";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

const bodySchema = z.object({ pendingGroupId: rowId, ticketId: rowId, seen: seenTexts });

/**
 * Add to Ticket: a client's pending texts join one of that client's
 * Tickets. A Done Ticket reopens. Safe to repeat.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { organizationId } = await params;
  if (!isRowId(organizationId)) return jsonError("That client no longer exists.");
  const input = await parseJsonBody(request, bodySchema);
  if (!input) return jsonError("Choose a Ticket.");

  try {
    const result = await createProductionTicketDesk().attachPendingTexts({
      organizationId,
      pendingGroupId: input.pendingGroupId,
      seen: input.seen ?? null,
      ticketId: input.ticketId,
    });
    switch (result.status) {
      case "attached":
        return NextResponse.json({ ticketId: result.ticketId, reopened: result.reopened });
      case "already_in_ticket":
        // A double-submit lands here too: the texts are in a Ticket either way.
        return NextResponse.json({ ticketId: result.ticketId });
      case "stale_view":
        return NextResponse.json({ error: staleTextsMessage, reason: result.status }, { status: 409 });
      case "not_found":
        return jsonError("Those texts no longer exist.", 404);
      case "ticket_not_found":
        return jsonError("That Ticket isn't this client's anymore.", 404);
    }
  } catch (error) {
    console.error("Inbox attach route error:", errorSummary(error));
    return jsonError("Unable to add the texts to the Ticket.", 500);
  }
}
