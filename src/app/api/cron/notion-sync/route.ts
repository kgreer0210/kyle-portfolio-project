import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cronAuth";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";

export const runtime = "nodejs";
export const maxDuration = 300;
/**
 * Room left for one follow-up already started when the sweep's deadline
 * passes: triage, then Twilio and Notion calls bounded at 20 s each.
 */
const FOLLOW_UP_MARGIN_SECONDS = 120;

/**
 * Notion Done sync (ADR-0001), triggered by Vercel Cron (see vercel.json) or
 * any scheduler that sends `Authorization: Bearer $CRON_SECRET`. A Ticket
 * whose Notion task is Done is set to Done through the desk. It also
 * finishes any new Ticket's follow-up left unfinished (a died request, or a
 * failed Notion task or welcome text), then forgets Twilio delivery
 * statuses staged over 7 days ago for a MessageSid no text got.
 *
 * The Notion sync runs first: a slow follow-up sweep (triage, Twilio and
 * Notion calls) must never use up the time limit before a Ticket Kyle
 * finished in Notion is closed. The sweep then gets what is left, minus a
 * margin, and stops starting new follow-ups when it runs out. Before the
 * follow-ups, under the same deadline, it retries failed Done notices.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCron(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  const desk = createProductionTicketDesk();
  const result = await desk.syncNotionTasks();
  const deadline = startedAt + (maxDuration - FOLLOW_UP_MARGIN_SECONDS) * 1000;
  const doneNotices = await desk.retryFailedDoneNotices({ deadline });
  const followUps = await desk.resumeUnfinishedFollowUps({ deadline });
  const stagedDeliveryStatuses = await desk.sweepStagedTextDeliveries();
  return NextResponse.json({ ok: true, ...result, doneNotices, followUps, stagedDeliveryStatuses });
}
