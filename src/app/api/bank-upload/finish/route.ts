import type { NextRequest } from "next/server";
import { z } from "zod";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import {
  bankUploadJson,
  bankUploadRateLimit,
  rateLimited,
  readBankUploadBody,
  tokenField,
} from "@/lib/bankDocuments/publicRoute";
import { errorSummary } from "@/lib/safeError";

// Finishing reads the file (up to 10 MB) back from storage to check it.
export const maxDuration = 60;

const bodySchema = z.object({ token: tokenField });

/**
 * The browser's upload finished: the server checks the file is really a
 * PDF, JPG or PNG, records the Bank document, closes the link and alerts
 * Kyle. Safe to repeat.
 */
export async function POST(request: NextRequest) {
  const wait = await bankUploadRateLimit(request);
  if (wait !== null) return rateLimited(wait);
  const body = await readBankUploadBody(request, bodySchema);
  if (!body) return bankUploadJson({ status: "invalid_request" }, 400);
  try {
    return bankUploadJson(await createProductionBankDocumentService().finishUpload(body.token));
  } catch (error) {
    console.error("[bank-upload] finish failed:", errorSummary(error));
    return bankUploadJson({ status: "error" }, 500);
  }
}
