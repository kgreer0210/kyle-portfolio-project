import { NextResponse, type NextRequest } from "next/server";
import { isRowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ documentId: string }>;
}

/**
 * Delete the file for good. The row stays as the retention record. The
 * admin warns first when the keep-until date hasn't passed; the server
 * allows it either way (Kyle's decision).
 */
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  let adminId: string;
  try {
    adminId = (await requireApiAdminUser()).user.id;
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { documentId } = await params;
  if (!isRowId(documentId)) return jsonError("File not found.", 404);

  try {
    const result = await createProductionBankDocumentService().deleteBankDocument(documentId, adminId);
    if (result.status === "not_found") return jsonError("File not found.", 404);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[bank-documents] delete failed:", errorSummary(error));
    return jsonError("Unable to delete the file.", 500);
  }
}
