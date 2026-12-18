import { NextResponse, type NextRequest } from "next/server";
import { isRowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ documentId: string }>;
}

/** Send Kyle to a 60-second signed download of the file. Admins only. */
export async function GET(_request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { documentId } = await params;
  if (!isRowId(documentId)) return jsonError("Bank document not found.", 404);

  try {
    const url = await createProductionBankDocumentService().downloadUrl(documentId);
    if (!url) return jsonError("Bank document not found.", 404);
    const response = NextResponse.redirect(url, 303);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  } catch (error) {
    console.error("[bank-documents] download failed:", errorSummary(error));
    return jsonError("Unable to download the Bank document.", 500);
  }
}
