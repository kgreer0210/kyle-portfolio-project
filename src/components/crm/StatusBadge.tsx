import type { TicketStatus } from "@/types/crm";
import { ticketStatusLabels } from "@/lib/crm";

const statusClasses: Record<TicketStatus, string> = {
  open: "border-cyan-400/40 bg-cyan-400/10 text-cyan-200",
  waiting_on_client: "border-amber-400/40 bg-amber-400/10 text-amber-200",
  done: "border-emerald-400/40 bg-emerald-400/10 text-emerald-200",
};

export default function StatusBadge({ status }: { status: TicketStatus }) {
  return (
    <span
      className={`inline-flex rounded-full border px-3 py-1 text-xs font-semibold uppercase tracking-[0.18em] ${statusClasses[status]}`}
    >
      {ticketStatusLabels[status]}
    </span>
  );
}
