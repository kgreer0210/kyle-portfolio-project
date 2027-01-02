import fs from "node:fs";
import path from "node:path";
import { errorSummary } from "@/lib/safeError";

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
