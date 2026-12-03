import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cronAuth";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Notion Done sync (ADR-0001), triggered by Vercel Cron (see vercel.json) or
 * any scheduler that sends `Authorization: Bearer $CRON_SECRET`. A Ticket
 * whose Notion task is Done is set to Done through the desk. It also
 * finishes any new Ticket's follow-up left unfinished (a died request, or a
 * failed Notion task or welcome text).
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCron(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const desk = createProductionTicketDesk();
  const followUps = await desk.resumeUnfinishedFollowUps();
  const result = await desk.syncNotionTasks();
  return NextResponse.json({ ok: true, ...result, followUps });
}
