import { after, NextResponse } from "next/server";
import { isRowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

// Triage (an LLM call) runs after the response.
export const maxDuration = 60;

interface RouteParams {
  params: Promise<{ heldConversationId: string }>;
}

/**
 * Kyle approved a held conversation from the admin (#181): the desk opens
 * one Text Ticket from it and acknowledges the client.
 */
export async function POST(_request: Request, { params }: RouteParams) {
  let admin: { id: string; email: string };
  try {
    const context = await requireApiAdminUser();
    admin = { id: context.user.id, email: context.profile.email };
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { heldConversationId } = await params;
  if (!isRowId(heldConversationId)) return jsonError("That held text no longer exists.");
  try {
    const result = await createProductionTicketDesk().approveHeldText({ heldConversationId, admin });
    switch (result.status) {
      case "approved":
        // Triage and the Notion task run after the response.
        after(result.followUp);
        return NextResponse.json({ ticketId: result.ticket.id }, { status: 201 });
      case "already_approved":
        // Approved by an earlier attempt whose follow-up didn't finish: resume it.
        if (result.followUp) after(result.followUp);
        return NextResponse.json(
          { error: "That held text was already approved.", ticketId: result.ticket.id },
          { status: 409 },
        );
      case "already_settled":
        return jsonError(`That held text was already ${result.state}.`, 409);
      case "not_found":
        return jsonError("That held text no longer exists.", 404);
    }
  } catch (error) {
    console.error("Held text approve route error:", errorSummary(error));
    return jsonError("Unable to approve the held text.", 500);
  }
}
