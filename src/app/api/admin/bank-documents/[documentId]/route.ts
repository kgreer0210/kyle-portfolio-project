import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { easternDate } from "@/lib/bankDocuments/rules";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ documentId: string }>;
}

const bodySchema = z.object({ revocationDate: z.iso.date().nullable() });

/** Record or clear a Bank document's Revocation date. */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { documentId } = await params;
  if (!isRowId(documentId)) return jsonError("Bank document not found.", 404);
  const body = await parseJsonBody(request, bodySchema);
  if (!body) return jsonError("Enter the Revocation date as a date.");
  if (body.revocationDate && body.revocationDate > easternDate(new Date())) {
    return jsonError("The Revocation date can't be in the future.");
  }

  try {
    const saved = await createProductionBankDocumentService().setRevocationDate(
      documentId,
      body.revocationDate,
    );
    if (!saved) return jsonError("Bank document not found.", 404);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[bank-documents] revocation date failed:", errorSummary(error));
    return jsonError("Unable to save the Revocation date.", 500);
  }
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
  if (!isRowId(documentId)) return jsonError("Bank document not found.", 404);

  try {
    const result = await createProductionBankDocumentService().deleteBankDocument(documentId, adminId);
    if (result.status === "not_found") return jsonError("Bank document not found.", 404);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[bank-documents] delete failed:", errorSummary(error));
    return jsonError("Unable to delete the Bank document.", 500);
  }
}
