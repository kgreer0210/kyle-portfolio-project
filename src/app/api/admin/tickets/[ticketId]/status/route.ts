import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{
    ticketId: string;
  }>;
}

// The desk owns which states are valid.
const bodySchema = z.object({ status: z.string() });

export async function PATCH(request: NextRequest, { params }: RouteParams) {
  let context;

  try {
    context = await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  try {
    const { ticketId } = await params;
    // A malformed ID names no Ticket: the same 404 as a missing one.
    if (!isRowId(ticketId)) return jsonError("Ticket not found.", 404);
    const body = await parseJsonBody(request, bodySchema);
    if (!body) return jsonError("Invalid ticket status.");

    const result = await createProductionTicketDesk().setTicketState({
      ticketId,
      status: body.status,
      actorId: context.user.id,
    });

    switch (result.status) {
      case "not_found":
        return jsonError("Ticket not found.", 404);
      case "invalid":
        return jsonError("Invalid ticket status.");
      case "conflict":
        return jsonError("This ticket changed while you were editing. Refresh and try again.", 409);
      default:
        return NextResponse.json({ ok: true });
    }
  } catch (error) {
    console.error("Ticket status route error:", errorSummary(error));
    return jsonError("An unexpected error occurred while updating the ticket.", 500);
  }
}
