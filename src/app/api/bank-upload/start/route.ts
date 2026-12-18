import type { NextRequest } from "next/server";
import { z } from "zod";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import {
  bankUploadJson,
  bankUploadRateLimit,
  rateLimited,
  readBankUploadBody,
  tokenField,
  verifyBankUploadTurnstile,
} from "@/lib/bankDocuments/publicRoute";
import { errorSummary } from "@/lib/safeError";

// Starting may finish a file that already arrived, reading it (up to 10 MB) back.
export const maxDuration = 60;

const bodySchema = z.object({
  token: tokenField,
  turnstileToken: z.string().max(4096).optional(),
  mimeType: z.string().max(100),
  size: z.number(),
});

/**
 * Hand the browser a single-use slot to upload one file straight to the
 * private bucket (Vercel never carries the file). Needs Turnstile.
 */
export async function POST(request: NextRequest) {
  const wait = await bankUploadRateLimit(request);
  if (wait !== null) return rateLimited(wait);
  const body = await readBankUploadBody(request, bodySchema);
  if (!body) return bankUploadJson({ status: "invalid_request" }, 400);

  const check = await verifyBankUploadTurnstile(request, body.turnstileToken);
  if (check === "rejected") return bankUploadJson({ status: "check_failed" }, 403);
  if (check === "unavailable") return bankUploadJson({ status: "check_unavailable" }, 503);

  try {
    const result = await createProductionBankDocumentService().startUpload(body.token, {
      mimeType: body.mimeType,
      size: body.size,
    });
    return bankUploadJson(result);
  } catch (error) {
    console.error("[bank-upload] start failed:", errorSummary(error));
    return bankUploadJson({ status: "error" }, 500);
  }
}
