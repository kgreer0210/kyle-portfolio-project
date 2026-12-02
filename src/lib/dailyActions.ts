/**
 * Decide what the daily job should do. Pure so the timing rules are tested
 * without a database; the cron route executes the returned plan.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const dailyRules = {
  /** Nudge a client this many days after a ticket starts waiting on them. */
  nudgeAfterDays: 3,
  /** Auto-resolve a ticket still waiting after this many days. */
  resolveAfterDays: 10,
} as const;

export interface WaitingTicket {
  id: string;
  organization_id: string;
  title: string;
  status: string;
  waiting_since: string | null;
  nudged_at: string | null;
}

export interface DailyPlan {
  nudge: WaitingTicket[];
  resolve: WaitingTicket[];
}

function daysBetween(from: string, now: Date): number {
  return (now.getTime() - new Date(from).getTime()) / DAY_MS;
}

export function planDailyActions(args: {
  now: Date;
  tickets: WaitingTicket[];
}): DailyPlan {
  const { now } = args;
  const plan: DailyPlan = { nudge: [], resolve: [] };

  for (const ticket of args.tickets) {
    if (ticket.status !== "waiting_on_client" || !ticket.waiting_since) {
      continue;
    }

    const waitingDays = daysBetween(ticket.waiting_since, now);

    if (waitingDays >= dailyRules.resolveAfterDays) {
      plan.resolve.push(ticket);
      continue;
    }

    // One nudge per waiting period: a nudge older than waiting_since belongs
    // to an earlier period and doesn't count.
    const alreadyNudged =
      !!ticket.nudged_at &&
      new Date(ticket.nudged_at).getTime() >= new Date(ticket.waiting_since).getTime();

    if (waitingDays >= dailyRules.nudgeAfterDays && !alreadyNudged) {
      plan.nudge.push(ticket);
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
