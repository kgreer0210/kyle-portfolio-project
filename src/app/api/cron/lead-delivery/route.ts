import { NextRequest, NextResponse } from "next/server";
import { sweepChatDigests } from "@/lib/chatDigestDelivery";
import { sweepContactLeadDeliveries } from "@/lib/contactLeadDelivery";
import { isAuthorizedCron } from "@/lib/cronAuth";
import { errorSummary } from "@/lib/safeError";

export const runtime = "nodejs";
export const maxDuration = 300;
/** Room for the item a sweep started just before its deadline. */
const MARGIN_SECONDS = 90;

interface Sweep {
  /** The key of this sweep's result in the response. */
  name: string;
  /** Must start no new item after `deadline` (epoch ms). */
  run: (options: { deadline: number }) => Promise<object>;
}

/** Add a sweep here to run it on the same schedule. */
const SWEEPS: Sweep[] = [
  { name: "contactLeads", run: sweepContactLeadDeliveries },
  { name: "chatDigests", run: sweepChatDigests },
];

/**
 * Daily (vercel.json): retries Lead notifications and chat digests that
 * failed or never ran, and ends idle chat conversations.
 * Sweeps run side by side, so one that is slow or throws holds up no other.
 * The answer is 500 when any sweep threw.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCron(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const deadline = Date.now() + (maxDuration - MARGIN_SECONDS) * 1000;
  let ok = true;
  const results = await Promise.all(
    SWEEPS.map(async ({ name, run }) => {
      try {
        return [name, await run({ deadline })] as const;
      } catch (error) {
        ok = false;
        console.error(`[lead-delivery] ${name} sweep failed:`, errorSummary(error));
        return [name, { error: "sweep_failed" }] as const;
      }
    }),
  );
  return NextResponse.json({ ok, ...Object.fromEntries(results) }, { status: ok ? 200 : 500 });
}
