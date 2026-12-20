import { NextResponse, type NextRequest } from "next/server";
import { isRowId } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ uploadId: string }>;
}

/** Kyle's upload reached the bucket: check the file and record it. */
export async function POST(_request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { uploadId } = await params;
  if (!isRowId(uploadId)) return jsonError("Upload not found.", 404);

  try {
    const { status } = await createProductionBankDocumentService().finishAdminUpload(uploadId);
    switch (status) {
      case "received":
        return NextResponse.json({ ok: true });
      case "invalid_file":
        return jsonError("That file isn't a real PDF, JPG, or PNG.");
      case "slot_filled":
        return jsonError("Another file got there first, so this one wasn't kept.", 409);
      case "not_uploaded":
      case "closed":
        return jsonError("The upload didn't finish. Please try again.", 409);
    }
  } catch (error) {
    console.error("[bank-documents] finish admin upload failed:", errorSummary(error));
    return jsonError("Unable to save the file.", 500);
  }
}
