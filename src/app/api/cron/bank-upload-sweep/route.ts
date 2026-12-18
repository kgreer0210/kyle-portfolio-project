import { NextRequest, NextResponse } from "next/server";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { isAuthorizedCron } from "@/lib/cronAuth";
import { errorSummary } from "@/lib/safeError";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Daily (vercel.json): remove files left by Upload links that closed
 * unfinished, once their two-hour upload slots have run out, so a file that
 * lands after a link was cancelled or expired is never kept unrecorded.
 * Received Bank documents are never touched (docs/domain/bank-documents.md).
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCron(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const result = await createProductionBankDocumentService().sweepUnfinishedUploads();
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    console.error("[bank-documents] sweep failed:", errorSummary(error));
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
