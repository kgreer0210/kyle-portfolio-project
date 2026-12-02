import { NextRequest, NextResponse } from "next/server";
import {
  isAuthorizedCron,
  planDailyActions,
  type OpenRequest,
} from "@/lib/dailyActions";
import { sendRequestReminderEmail } from "@/lib/crm-notifications";
import { sowBucket } from "@/lib/sowStorage";
import { createAdminSupabaseClient } from "@/lib/supabase";
import {
  claimNotificationDelivery,
  markNotificationDeliveryFailed,
  markNotificationDeliverySent,
  requestReminderPeriodKey,
} from "@/lib/notificationDeliveries";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Daily housekeeping, triggered by Vercel Cron (see vercel.json) or any
 * scheduler that sends `Authorization: Bearer $CRON_SECRET`.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorizedCron(request.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = createAdminSupabaseClient();
  const now = new Date();

  const [
    { data: requests, error: requestsError },
    { data: pendingDirs },
    { data: sowRows },
  ] = await Promise.all([
    supabase
      .from("project_requests")
      .select("id, organization_id, project_id, title, status, due_date, last_reminded_at, projects!inner(status)")
      .neq("status", "done")
      .not("due_date", "is", null)
      .eq("projects.status", "active"),
    supabase.storage.from(sowBucket).list("pending", { limit: 1000 }),
    supabase.from("project_sow").select("storage_path").like("storage_path", "pending/%"),
  ]);

  if (requestsError) {
    console.error("Daily job load error:", requestsError);
    return NextResponse.json({ error: "Load failed" }, { status: 500 });
  }

  // pending/<uuid>/<file>: list each upload folder to get file timestamps.
  const pendingFiles: Array<{ path: string; created_at: string | null }> = [];
  for (const dir of pendingDirs || []) {
    const { data: files } = await supabase.storage.from(sowBucket).list(`pending/${dir.name}`);
    for (const file of files || []) {
      pendingFiles.push({ path: `pending/${dir.name}/${file.name}`, created_at: file.created_at ?? null });
    }
  }

  const plan = planDailyActions({
    now,
    requests: (requests || []) as unknown as OpenRequest[],
    pendingSowFiles: pendingFiles,
    referencedSowPaths: new Set(
      (sowRows || []).map((row) => (row as { storage_path: string }).storage_path),
    ),
  });

  const nowIso = now.toISOString();
  const summary = { reminded: 0, sowFilesDeleted: 0, errors: 0 };

  for (const [organizationId, items] of plan.remind) {
    const sortedItems = [...items].sort((a, b) => a.id.localeCompare(b.id));
    const delivery = await claimNotificationDelivery(supabase, {
      kind: "project_request_reminder",
      resourceId: organizationId,
      periodKey: requestReminderPeriodKey(sortedItems),
      now: nowIso,
    }).catch((claimError) => {
      console.error("Request reminder delivery claim error:", claimError);
      return null;
    });
    if (!delivery) {
      summary.errors += 1;
      continue;
    }
    if (!delivery.claimed && !delivery.alreadySent) continue;

    if (delivery.claimed) {
      const sent = await sendRequestReminderEmail({
        organizationId,
        items: sortedItems,
        idempotencyKey: `crm-delivery/${delivery.deliveryId}`,
      }).catch((sendError) => {
        console.error("Request reminder email error:", sendError);
        return false;
      });
      if (!sent) {
        await markNotificationDeliveryFailed(
          supabase,
          delivery,
          "Project-request reminder was not accepted by the email provider",
          nowIso,
        ).catch((markError) =>
          console.error("Request reminder delivery release error:", markError),
        );
        summary.errors += 1;
        continue;
      }
      // Only a definitive "lost the claim" answer skips the business-state
      // update; an RPC error leaves it to the reconcile path below.
      let lostClaim = false;
      try {
        lostClaim = !(await markNotificationDeliverySent(supabase, delivery, nowIso));
      } catch (markError) {
        summary.errors += 1;
        console.error("Request reminder delivery completion error:", markError);
      }
      if (lostClaim) {
        continue;
      }
    }

    const { error } = await supabase
      .from("project_requests")
      .update({ last_reminded_at: nowIso })
      .in(
        "id",
        sortedItems.map((item) => item.id),
      );
    if (error) {
      summary.errors += 1;
      continue;
    }
    summary.reminded += items.length;
  }

  if (plan.deleteSowFiles.length > 0) {
    const { error } = await supabase.storage.from(sowBucket).remove(plan.deleteSowFiles);
    if (error) {
      summary.errors += 1;
      console.error("Pending SOW cleanup error:", error);
    } else {
      summary.sowFilesDeleted = plan.deleteSowFiles.length;
    }
  }

  return NextResponse.json({ ok: true, ...summary });
}
