import { NextResponse } from "next/server";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { isRowId } from "@/lib/adminRouteInput";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ unmatchedTextId: string }>;
}

/** Kyle ignored an Unmatched text. Nothing else happens. */
export async function POST(_request: Request, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { unmatchedTextId } = await params;
  if (!isRowId(unmatchedTextId)) return jsonError("That text no longer exists.");
  try {
    const result = await createProductionTicketDesk().ignoreUnmatchedText(unmatchedTextId);
    switch (result.status) {
      case "ignored":
        return NextResponse.json({ ok: true });
      case "not_found":
        return jsonError("That text no longer exists.", 404);
      case "already_resolved":
        return jsonError(`That text was already ${result.outcome}.`, 409);
    }
  } catch (error) {
    console.error("Unmatched text ignore route error:", errorSummary(error));
    return jsonError("Unable to ignore the text.", 500);
  }
}
