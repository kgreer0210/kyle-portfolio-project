import { NextRequest, NextResponse } from "next/server";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { sendTicketDoneEmail } from "@/lib/crm-notifications";
import { ticketStatusLabels } from "@/lib/crm";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { planTicketStatusChange } from "@/lib/ticketStatus";
import type { TicketStatus } from "@/types/crm";

interface RouteParams {
  params: Promise<{
    ticketId: string;
  }>;
}

export async function PATCH(request: NextRequest, { params }: RouteParams) {
  let context;

  try {
    context = await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  try {
    const { ticketId } = await params;
    const body = (await request.json()) as { status?: unknown };

    const adminSupabase = createAdminSupabaseClient();
    const { data: ticket, error: ticketLookupError } = await adminSupabase
      .from("tickets")
      .select("id, organization_id, title, status")
      .eq("id", ticketId)
      .maybeSingle();

    if (ticketLookupError) {
      console.error("Ticket lookup error:", ticketLookupError);
      return jsonError("Unable to load the ticket.", 500);
    }

    if (!ticket) {
      return jsonError("Ticket not found.", 404);
    }

    const currentStatus = ticket.status as TicketStatus;
    const plan = planTicketStatusChange(currentStatus, body.status, new Date().toISOString());

    if (plan.kind === "invalid") {
      return jsonError("Invalid ticket status.");
    }

    if (plan.kind === "unchanged") {
      return NextResponse.json({ ok: true });
    }

    // Only apply the change if nobody moved the ticket meanwhile, so a race
    // can't send the Done notice twice.
    const { data: updated, error: updateError } = await adminSupabase
      .from("tickets")
      .update(plan.update)
      .eq("id", ticket.id)
      .eq("status", currentStatus)
      .select("id")
      .maybeSingle();

    if (updateError) {
      console.error("Ticket status update error:", updateError);
      return jsonError("Unable to update the ticket status.", 500);
    }

    if (!updated) {
      return jsonError("This ticket changed while you were editing. Refresh and try again.", 409);
    }

    const nextStatus = plan.update.status;
    await adminSupabase.from("ticket_messages").insert({
      ticket_id: ticket.id,
      organization_id: ticket.organization_id,
      author_id: context.user.id,
      visibility: "public",
      body: `Status changed from ${ticketStatusLabels[currentStatus]} to ${ticketStatusLabels[nextStatus]}.`,
      is_system: true,
    });

    if (plan.notifyClientDone) {
      await sendTicketDoneEmail({
        organizationId: ticket.organization_id,
        ticketId: ticket.id,
        title: ticket.title,
      }).catch((notificationError) => {
        console.error("Ticket Done notification error:", notificationError);
      });
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Ticket status route error:", error);
    return jsonError("An unexpected error occurred while updating the ticket.", 500);
  }
}
