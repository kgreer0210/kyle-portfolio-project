import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { BANK_FILE_KINDS } from "@/lib/bankDocuments/rules";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ authorizationId: string }>;
}

const bodySchema = z.object({
  kind: z.enum(BANK_FILE_KINDS),
  mimeType: z.string().max(100),
  size: z.number(),
});

/**
 * Start Kyle's own upload into one slot: an upload slot his browser sends
 * the file to directly (it never passes through Vercel), then
 * /api/admin/bank-uploads/[uploadId]/finish. Never send the file's name.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  let adminId: string;
  try {
    adminId = (await requireApiAdminUser()).user.id;
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { authorizationId } = await params;
  if (!isRowId(authorizationId)) return jsonError("ACH authorization not found.", 404);
  const body = await parseJsonBody(request, bodySchema);
  if (!body) return jsonError("Choose a PDF, JPG, or PNG file.");

  try {
    const started = await createProductionBankDocumentService().startAdminUpload(
      { authorizationId, kind: body.kind, adminId },
      { mimeType: body.mimeType, size: body.size },
    );
    switch (started.status) {
      case "not_found":
        return jsonError("ACH authorization not found.", 404);
      case "slot_filled":
        return jsonError("This ACH authorization already has that file. Delete it first.", 409);
      case "invalid_file":
        return jsonError("Choose a PDF, JPG, or PNG file up to 10 MB.");
      case "ready":
        return NextResponse.json(
          { uploadId: started.uploadId, path: started.path, uploadToken: started.uploadToken },
          { headers: { "Cache-Control": "no-store" } },
        );
    }
  } catch (error) {
    console.error("[bank-documents] start admin upload failed:", errorSummary(error));
    return jsonError("Unable to upload the file.", 500);
  }
}
