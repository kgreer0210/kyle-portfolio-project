import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getContactLeadTier } from "@/lib/contactLeadDelivery";
import { errorSummary } from "@/lib/safeError";

const bodySchema = z.object({ tierRef: z.uuid() });

/**
 * The tier of a Lead /api/contact just stored, which is worked out after
 * that response. `tierRef` is the random id only the sender received. The
 * answer is the tier alone, or null while it is pending.
 */
export async function POST(request: NextRequest) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid reference" }, { status: 400 });
  }
  try {
    return NextResponse.json({ tier: await getContactLeadTier(parsed.data.tierRef) });
  } catch (error) {
    console.error("[lead-delivery] tier lookup failed:", errorSummary(error));
    return NextResponse.json({ error: "Tier unavailable" }, { status: 503 });
  }
}
