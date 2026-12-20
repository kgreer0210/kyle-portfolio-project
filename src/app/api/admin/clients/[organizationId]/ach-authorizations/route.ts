import { NextResponse, type NextRequest } from "next/server";
import { isRowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ organizationId: string }>;
}

/** Start an ACH authorization for one of the client's bank accounts. */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  let adminId: string;
  try {
    adminId = (await requireApiAdminUser()).user.id;
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { organizationId } = await params;
  if (!isRowId(organizationId)) return jsonError("Client not found.", 404);

  try {
    const started = await createProductionBankDocumentService().startAuthorization({
      organizationId,
      adminId,
    });
    if (!started) return jsonError("Client not found.", 404);
    return NextResponse.json(started);
  } catch (error) {
    console.error("[bank-documents] start authorization failed:", errorSummary(error));
    return jsonError("Unable to start the ACH authorization.", 500);
  }
}
