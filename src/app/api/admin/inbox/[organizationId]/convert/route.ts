import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody, rowId, seenTexts } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { TICKET_TITLE_MAX_LENGTH } from "@/components/crm/chat/types";
import { staleTextsMessage } from "@/lib/ticketDesk/desk";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

// Triage (an LLM call) and the Notion task run after the response.
export const maxDuration = 60;

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

const bodySchema = z.object({
  pendingGroupId: rowId,
  seen: seenTexts,
  /** Kyle's edited title; blank uses the first text's first line. */
  title: z.string().trim().max(TICKET_TITLE_MAX_LENGTH).nullish(),
});

/**
 * Convert to Ticket: a client's pending texts open a Text Ticket. Triage
 * and the Notion task run after the response; the client gets no message.
 * A double-submit answers with the Ticket the first one made.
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
  if (!input) return jsonError(`Give the Ticket a title (up to ${TICKET_TITLE_MAX_LENGTH} characters).`);

  try {
    const result = await createProductionTicketDesk().convertPendingTexts({
      organizationId,
      pendingGroupId: input.pendingGroupId,
      seen: input.seen ?? null,
      title: input.title || null,
      actor: { id: context.user.id, email: context.profile.email ?? "" },
    });
    switch (result.status) {
      case "converted":
        after(result.followUp);
        return NextResponse.json(
          { ticketId: result.ticket.id, ticketNumber: result.ticket.number },
          { status: 201 },
        );
      case "already_in_ticket":
        // A double-submit, or an earlier convert whose follow-up didn't finish: resume it.
        if (result.followUp) after(result.followUp);
        return NextResponse.json({ ticketId: result.ticketId });
      case "stale_view":
        return NextResponse.json({ error: staleTextsMessage, reason: result.status }, { status: 409 });
      case "not_found":
        return jsonError("Those texts no longer exist.", 404);
    }
  } catch (error) {
    console.error("Inbox convert route error:", errorSummary(error));
    return jsonError("Unable to convert the texts.", 500);
  }
}
