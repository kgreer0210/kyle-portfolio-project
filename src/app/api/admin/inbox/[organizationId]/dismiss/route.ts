import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody, rowId, seenTexts } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { staleTextsMessage } from "@/lib/ticketDesk/desk";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

const bodySchema = z.object({ pendingGroupId: rowId, seen: seenTexts });

/** No reply needed: archive a client's pending texts silently. Safe to repeat. */
export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { organizationId } = await params;
  if (!isRowId(organizationId)) return jsonError("That client no longer exists.");
  const input = await parseJsonBody(request, bodySchema);
  if (!input) return jsonError("Invalid request body.");

  try {
    const result = await createProductionTicketDesk().dismissPendingTexts({
      organizationId,
      pendingGroupId: input.pendingGroupId,
      seen: input.seen ?? null,
    });
    switch (result.status) {
      case "archived":
      case "already_handled":
        // A double-submit lands here too: the texts are handled either way.
        return NextResponse.json({ ok: true });
      case "stale_view":
        return NextResponse.json({ error: staleTextsMessage, reason: result.status }, { status: 409 });
      case "not_found":
        return jsonError("Those texts no longer exist.", 404);
    }
  } catch (error) {
    console.error("Inbox dismiss route error:", errorSummary(error));
    return jsonError("Unable to archive the texts.", 500);
  }
}
