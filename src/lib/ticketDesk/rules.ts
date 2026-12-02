import type { TicketChannel, TicketStatus } from "@/types/crm";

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

/**
 * Whether the desk may message the client about a Ticket on this Channel.
 * A Logged ticket is silent: Kyle keeps that conversation on his personal
 * phone, so no acknowledgement, Relay alert reply, reply delivery or Done
 * notice ever reaches the client (GLOSSARY.md, "Logged ticket"). Every
 * client-facing send, email or text, must check this.
 */
export function messagesClient(channel: TicketChannel): boolean {
  return channel !== "logged";
}
