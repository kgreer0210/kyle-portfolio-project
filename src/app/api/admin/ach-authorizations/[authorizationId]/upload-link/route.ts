import { NextResponse, type NextRequest } from "next/server";
import { isRowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ authorizationId: string }>;
}

const noStore = { headers: { "Cache-Control": "no-store" } };

/**
 * Make the ACH authorization's Upload link, cancelling the client's unused
 * one. The URL is in this response only: the database keeps just a hash of
 * its secret.
 */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  let adminId: string;
  try {
    adminId = (await requireApiAdminUser()).user.id;
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { authorizationId } = await params;
  if (!isRowId(authorizationId)) return jsonError("ACH authorization not found.", 404);

  try {
    const made = await createProductionBankDocumentService().createUploadLink({
      authorizationId,
      adminId,
    });
    if (!made.ok) {
      return made.reason === "slot_filled"
        ? jsonError("This ACH authorization already has a Bank document. Delete it first.", 409)
        : jsonError("ACH authorization not found.", 404);
    }
    return NextResponse.json({ url: made.url, expiresAt: made.expiresAt }, noStore);
  } catch (error) {
    console.error("[bank-documents] create link failed:", errorSummary(error));
    return jsonError("Unable to make an upload link.", 500);
  }
}

/** Cancel the ACH authorization's unused Upload link. */
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { authorizationId } = await params;
  if (!isRowId(authorizationId)) return jsonError("ACH authorization not found.", 404);

  try {
    return NextResponse.json(
      await createProductionBankDocumentService().cancelUploadLink(authorizationId),
      noStore,
    );
  } catch (error) {
    console.error("[bank-documents] cancel link failed:", errorSummary(error));
    return jsonError("Unable to cancel the upload link.", 500);
  }
}
