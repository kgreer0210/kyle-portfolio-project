import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isRowId, parseJsonBody } from "@/lib/adminRouteInput";
import { requireApiAdminUser } from "@/lib/api-auth";
import { jsonError, jsonFromAuthError } from "@/lib/api-response";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { easternDate } from "@/lib/bankDocuments/rules";
import { errorSummary } from "@/lib/safeError";

interface RouteParams {
  params: Promise<{ authorizationId: string }>;
}

const bodySchema = z.object({ revocationDate: z.iso.date().nullable() });

/** Record or clear the Revocation date, which covers both files. */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  try {
    await requireApiAdminUser();
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { authorizationId } = await params;
  if (!isRowId(authorizationId)) return jsonError("ACH authorization not found.", 404);
  const body = await parseJsonBody(request, bodySchema);
  if (!body) return jsonError("Enter the Revocation date as a date.");
  if (body.revocationDate && body.revocationDate > easternDate(new Date())) {
    return jsonError("The Revocation date can't be in the future.");
  }

  try {
    const saved = await createProductionBankDocumentService().setRevocationDate(
      authorizationId,
      body.revocationDate,
    );
    if (!saved) return jsonError("ACH authorization not found.", 404);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[bank-documents] revocation date failed:", errorSummary(error));
    return jsonError("Unable to save the Revocation date.", 500);
  }
}

/**
 * Remove an ACH authorization started by mistake. Refused once it has held
 * a file: it is then the retention record.
 */
export async function DELETE(_request: NextRequest, { params }: RouteParams) {
  let adminId: string;
  try {
    adminId = (await requireApiAdminUser()).user.id;
  } catch (error) {
    return jsonFromAuthError(error) || jsonError("Unauthorized", 401);
  }
  const { authorizationId } = await params;
  if (!isRowId(authorizationId)) return jsonError("ACH authorization not found.", 404);

  try {
    const { status } = await createProductionBankDocumentService().removeAuthorization(
      authorizationId,
      adminId,
    );
    if (status === "not_found") return jsonError("ACH authorization not found.", 404);
    if (status === "has_files") {
      return jsonError("This ACH authorization has held a file, so it stays as the record.", 409);
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[bank-documents] remove authorization failed:", errorSummary(error));
    return jsonError("Unable to remove the ACH authorization.", 500);
  }
}
