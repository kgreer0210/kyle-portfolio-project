import { NextResponse } from "next/server";
import { isRowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ heldConversationId: string }>;
}

/** Kyle ignored a held conversation from the admin (#181). Nothing is sent. */
export async function POST(_request: Request, { params }: RouteParams) {
  let settledBy: string;
  try {
    settledBy = (await requireApiAdminUser()).user.id;
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }

  const { heldConversationId } = await params;
  if (!isRowId(heldConversationId)) return jsonError("That held text no longer exists.");
  try {
    const result = await createProductionTicketDesk().ignoreHeldText({ heldConversationId, settledBy });
    switch (result.status) {
      case "ignored":
        return NextResponse.json({ ok: true });
      case "already_settled":
        return jsonError(`That held text was already ${result.state}.`, 409);
      case "not_found":
        return jsonError("That held text no longer exists.", 404);
    }
  } catch (error) {
    console.error("Held text ignore route error:", errorSummary(error));
    return jsonError("Unable to ignore the held text.", 500);
  }
}
