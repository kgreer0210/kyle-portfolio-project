import { NextRequest, NextResponse } from "next/server";
import {
  isAuthorizedCron,
  planDailyActions,
  type WaitingTicket,
} from "@/lib/dailyActions";
import {
  sendAutoResolvedEmail,
  sendWaitingNudgeEmail,
} from "@/lib/crm-notifications";
import { createAdminSupabaseClient } from "@/lib/supabase";
import {
  claimNotificationDelivery,
  markNotificationDeliveryFailed,
  markNotificationDeliverySent,
  waitingNudgePeriodKey,
} from "@/lib/notificationDeliveries";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Daily housekeeping, triggered by Vercel Cron (see vercel.json) or any
 * scheduler that sends `Authorization: Bearer $CRON_SECRET`.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCron(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = createAdminSupabaseClient();
  const now = new Date();

  const { data: tickets, error: ticketsError } = await supabase
    .from("tickets")
    .select("id, organization_id, title, status, waiting_since, nudged_at")
    .eq("status", "waiting_on_client");
  if (ticketsError) {
    console.error("Daily job load error:", ticketsError);
    return NextResponse.json({ error: "Load failed" }, { status: 500 });
  }

  const plan = planDailyActions({
    now,
    tickets: (tickets || []) as WaitingTicket[],
  });

  const nowIso = now.toISOString();
  const summary = { nudged: 0, resolved: 0, errors: 0 };

  for (const ticket of plan.nudge) {
    const delivery = await claimNotificationDelivery(supabase, {
      kind: "waiting_ticket_nudge",
      resourceId: ticket.id,
      periodKey: waitingNudgePeriodKey(ticket),
      now: nowIso,
    }).catch((claimError) => {
      console.error("Nudge delivery claim error:", claimError);
      return null;
    });
    if (!delivery) {
      summary.errors += 1;
      continue;
    }
    if (!delivery.claimed && !delivery.alreadySent) continue;

    if (delivery.claimed) {
      const sent = await sendWaitingNudgeEmail({
        organizationId: ticket.organization_id,
        ticketId: ticket.id,
        title: ticket.title,
        idempotencyKey: `crm-delivery/${delivery.deliveryId}`,
      }).catch((sendError) => {
        console.error("Nudge email error:", sendError);
        return false;
      });
      if (!sent) {
        await markNotificationDeliveryFailed(
          supabase,
          delivery,
          "Waiting-ticket nudge was not accepted by the email provider",
          nowIso,
        ).catch((markError) => console.error("Nudge delivery release error:", markError));
        summary.errors += 1;
        continue;
      }
      // Only a definitive "lost the claim" answer skips the business-state
      // update; an RPC error leaves it to the reconcile path below.
      let lostClaim = false;
      try {
        lostClaim = !(await markNotificationDeliverySent(supabase, delivery, nowIso));
      } catch (markError) {
        summary.errors += 1;
        console.error("Nudge delivery completion error:", markError);
      }
      if (lostClaim) {
        continue;
      }
    }

    const { error } = await supabase
      .from("tickets")
      .update({ nudged_at: nowIso })
      .eq("id", ticket.id)
      .eq("status", "waiting_on_client");
    if (error) {
      summary.errors += 1;
      continue;
    }
    summary.nudged += 1;
  }

  for (const ticket of plan.resolve) {
    const { data: updated, error } = await supabase
      .from("tickets")
      .update({
        status: "resolved",
        resolved_at: nowIso,
        last_activity_at: nowIso,
        waiting_since: null,
        nudged_at: null,
      })
      .eq("id", ticket.id)
      .eq("status", "waiting_on_client")
      .select("id")
      .maybeSingle();
    if (error || !updated) {
      if (error) summary.errors += 1;
      continue;
    }
    await supabase.from("ticket_messages").insert({
      ticket_id: ticket.id,
      organization_id: ticket.organization_id,
      author_id: null,
      visibility: "public",
      is_system: true,
      body: "Marked resolved automatically after no reply. Reply here to reopen.",
    });
    await sendAutoResolvedEmail({
      organizationId: ticket.organization_id,
      ticketId: ticket.id,
      title: ticket.title,
    }).catch((sendError) => {
      summary.errors += 1;
      console.error("Auto-resolve email error:", sendError);
    });
    summary.resolved += 1;
  }

  return NextResponse.json({ ok: true, ...summary });
}
