/**
 * Decide what the daily job should do. Pure so the timing rules are tested
 * without a database; the cron route executes the returned plan.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const dailyRules = {
  /** Minimum days between reminders for the same overdue request. */
  remindEveryDays: 3,
  /** Delete pending SOW uploads that were never used after this long. */
  pendingSowMaxAgeDays: 1,
} as const;

export interface OpenRequest {
  id: string;
  organization_id: string;
  project_id: string;
  title: string;
  status: string;
  due_date: string | null;
  last_reminded_at: string | null;
}

export interface PendingSowFile {
  path: string;
  created_at: string | null;
}

export interface DailyPlan {
  /** Overdue requests to remind, grouped by organization for one email each. */
  remind: Map<string, OpenRequest[]>;
  deleteSowFiles: string[];
}

function daysBetween(from: string, now: Date): number {
  return (now.getTime() - new Date(from).getTime()) / DAY_MS;
}

export function planDailyActions(args: {
  now: Date;
  requests: OpenRequest[];
  pendingSowFiles: PendingSowFile[];
  /** SOW paths referenced by project_sow, which must never be deleted. */
  referencedSowPaths: Set<string>;
}): DailyPlan {
  const { now } = args;
  const today = now.toISOString().slice(0, 10);
  const plan: DailyPlan = { remind: new Map(), deleteSowFiles: [] };

  for (const request of args.requests) {
    if (request.status === "done" || !request.due_date || request.due_date >= today) {
      continue;
    }
    if (
      request.last_reminded_at &&
      daysBetween(request.last_reminded_at, now) < dailyRules.remindEveryDays
    ) {
      continue;
    }
    const list = plan.remind.get(request.organization_id) ?? [];
    list.push(request);
    plan.remind.set(request.organization_id, list);
  }

  for (const file of args.pendingSowFiles) {
    if (!file.path.startsWith("pending/") || args.referencedSowPaths.has(file.path)) {
      continue;
    }
    if (file.created_at && daysBetween(file.created_at, now) >= dailyRules.pendingSowMaxAgeDays) {
      plan.deleteSowFiles.push(file.path);
    }
  }

  return plan;
}

/** Constant-time bearer check for the cron secret. */
export function isAuthorizedCron(authorization: string | null, secret: string | undefined) {
  if (!secret || !authorization) {
    return false;
  }
  const expected = `Bearer ${secret}`;
  if (authorization.length !== expected.length) {
    return false;
  }
  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= authorization.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return mismatch === 0;
}
