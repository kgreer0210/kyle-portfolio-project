import fs from "node:fs";
import path from "node:path";
import { createMemoryRateLimiter, hashForBucket, longestDenial } from "@/lib/rateLimit";
import { errorSummary } from "@/lib/safeError";
import { getSharedRateLimiter } from "@/lib/sharedRateLimiter";

/**
 * The client-safe checklist for the pre-submit ticket assistant. Clients can
 * coax a model into repeating its prompt, so this never reads the internal
 * rubric in `ticket-triage.md`. Read fresh per request, like chatKnowledge.ts.
 */
export function readTicketAssistChecklist(): string {
  try {
    return fs.readFileSync(
      path.join(process.cwd(), "src", "data", "knowledge", "ticket-assist.md"),
      "utf8",
    );
  } catch (error) {
    console.error("[ticket-assist] read checklist failed:", errorSummary(error));
    return "";
  }
}

// One Ticket takes about four messages, so this leaves room for several
// Tickets and retries while stopping a script from running up model costs.
const PER_MINUTE = { limit: 10, windowSeconds: 60 };
const PER_HOUR = { limit: 60, windowSeconds: 60 * 60 };

const memoryLimiter = createMemoryRateLimiter();

/** Seconds to wait when this signed-in user is over their limit, else null. */
export async function ticketAssistRateLimit(userId: string): Promise<number | null> {
  const { limiter, hashSecret } = getSharedRateLimiter(memoryLimiter, "ticket-assist");
  const userHash = hashForBucket(hashSecret, "ticket-assist-user", userId);
  // Separate keys: the two windows share a start at the top of each hour.
  return longestDenial(
    await limiter.hit([
      { key: `ticket-assist-user-m:${userHash}`, ...PER_MINUTE },
      { key: `ticket-assist-user-h:${userHash}`, ...PER_HOUR },
    ]),
  );
}

export function ticketAssistRateLimitMessage(retryAfterSeconds: number): string {
  const minutes = Math.ceil(retryAfterSeconds / 60);
  const wait = minutes <= 1 ? "about a minute" : `about ${minutes} minutes`;
  return `You've sent a lot of messages to the ticket assistant. Please try again in ${wait}, or use the form to submit your ticket now.`;
}
