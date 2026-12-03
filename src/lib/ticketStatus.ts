import type { TicketStatus } from "@/types/crm";

/** The three Ticket states, in workflow order. See GLOSSARY.md. */
export const ticketStatuses: TicketStatus[] = ["open", "waiting_on_client", "done"];

export function isTicketStatus(value: unknown): value is TicketStatus {
  return typeof value === "string" && (ticketStatuses as string[]).includes(value);
}

export type TicketStatusChangePlan =
  | { kind: "invalid" }
  | { kind: "unchanged" }
  | {
      kind: "change";
      update: { status: TicketStatus; done_at: string | null; last_activity_at: string };
      /** The only status change that emails the client is moving to Done. */
      notifyClientDone: boolean;
    };

/**
 * Decide what an admin status change does. Any state can move to any other;
 * setting the current state again is a no-op so a Done notice never repeats.
 */
export function planTicketStatusChange(
  current: TicketStatus,
  requested: unknown,
  now: string,
): TicketStatusChangePlan {
  if (!isTicketStatus(requested)) {
    return { kind: "invalid" };
  }
  if (requested === current) {
    return { kind: "unchanged" };
  }
  const isDone = requested === "done";
  return {
    kind: "change",
    update: { status: requested, done_at: isDone ? now : null, last_activity_at: now },
    notifyClientDone: isDone,
  };
}
