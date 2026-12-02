import type { TicketStatus } from "@/types/crm";

/**
 * A client message reopens a Waiting-on-client or Done Ticket to Open.
 * Returns the patch to apply, or null when the state stays as it is.
 */
export function statusAfterReply(
  currentStatus: TicketStatus,
): { status: "open"; doneAt: null } | null {
  if (currentStatus === "waiting_on_client" || currentStatus === "done") {
    return { status: "open", doneAt: null };
  }
  return null;
}
