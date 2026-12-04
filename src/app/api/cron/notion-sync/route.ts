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
 * settles Kyle's held answers whose every delivery died mid-way (the
 * backstop: never resent), and finishes any new Ticket's follow-up left
 * unfinished (a died request, or a failed Notion task or welcome text).
 *
 * The Notion sync runs first: a slow follow-up sweep (triage, Twilio and
 * Notion calls) must never use up the time limit before a Ticket Kyle
 * finished in Notion is closed. The sweep then gets what is left, minus a
 * margin, and stops starting new follow-ups when it runs out.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCron(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  const desk = createProductionTicketDesk();
  const result = await desk.syncNotionTasks();
  // Quick (a few rows at most), so it never eats the follow-up sweep's time.
  const heldAnswers = await desk.settleStaleHeldAnswers();
  const followUps = await desk.resumeUnfinishedFollowUps({
    deadline: startedAt + (maxDuration - FOLLOW_UP_MARGIN_SECONDS) * 1000,
  });
  return NextResponse.json({ ok: true, ...result, heldAnswers, followUps });
}
