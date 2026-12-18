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

const bodySchema = z.object({ token: tokenField });

/**
 * What the upload page shows for a link: open (with the client's first
 * name) or closed. Used, expired, cancelled and unknown links all answer
 * the same "closed". The secret comes in the body, never the URL.
 */
export async function POST(request: NextRequest) {
  const wait = await bankUploadRateLimit(request);
  if (wait !== null) return rateLimited(wait);
  const body = await readBankUploadBody(request, bodySchema);
  if (!body) return bankUploadJson({ state: "closed" });
  try {
    return bankUploadJson(await createProductionBankDocumentService().openUploadLink(body.token));
  } catch (error) {
    console.error("[bank-upload] open failed:", errorSummary(error));
    return bankUploadJson({ status: "error" }, 500);
  }
}
