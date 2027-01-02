export type ContactTier = "high" | "medium" | "low";

const POLL_INTERVAL_MS = 1500;
/** A little longer than the server's 15-second qualification limit. */
const MAX_POLLS = 14;

function isTier(value: unknown): value is ContactTier {
  return value === "high" || value === "medium" || value === "low";
}

/**
 * Waits for the tier /api/contact works out after answering. Resolves null
 * when it is cancelled, unavailable, or takes too long. Never rejects.
 */
export async function pollContactTier(
  tierRef: string,
  signal: AbortSignal,
): Promise<ContactTier | null> {
  for (let poll = 0; poll < MAX_POLLS; poll += 1) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    if (signal.aborted) return null;
    try {
      const response = await fetch("/api/contact/tier", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tierRef }),
        signal,
      });
      if (!response.ok) return null;
      const { tier } = (await response.json()) as { tier?: unknown };
      if (signal.aborted) return null;
      if (isTier(tier)) return tier;
    } catch {
      return null;
    }
  }
  return null;
}
