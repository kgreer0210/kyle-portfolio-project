import type { SupabaseClient } from "@supabase/supabase-js";
import { safeOperationError } from "@/lib/safeError";

/**
 * The admin held-text tab's data (#181, ADR-0003). Held texts and Kyle's
 * answers are admin-only: read only through the admin's own session
 * (`requireAdminUser`), whose RLS allows admins alone, never the service
 * role and never from portal or client code.
 */

export type HeldConversationState = "held" | "approved" | "answered" | "ignored";

export interface HeldConversationRow {
  id: string;
  number: number;
  state: HeldConversationState;
  held_at: string;
  approved_at: string | null;
  answered_at: string | null;
  ignored_at: string | null;
  ticket_id: string | null;
  organizations: { name: string | null } | null;
  held_texts: Array<{ id: string; from_number: string; body: string; received_at: string }>;
  held_answers: Array<{ id: string; body: string; answered_at: string }>;
}

export interface HeldConversationView {
  id: string;
  /** `H7`: the number Kyle's SMS commands name. */
  label: string;
  state: HeldConversationState;
  /** Still waiting on Kyle: Approve and Ignore apply. */
  open: boolean;
  clientName: string;
  heldAt: string;
  /** When it was approved, answered or ignored. */
  settledAt: string | null;
  ticketId: string | null;
  texts: Array<{ id: string; fromNumber: string; body: string; receivedAt: string }>;
  answers: Array<{ id: string; body: string; answeredAt: string }>;
}

const SELECT = `id, number, state, held_at, approved_at, answered_at, ignored_at, ticket_id,
  organizations(name),
  held_texts(id, from_number, body, received_at),
  held_answers(id, body, answered_at)`;

/** How many settled conversations the tab keeps for the record. */
const SETTLED_LIMIT = 50;

function settledAt(row: HeldConversationRow): string | null {
  return row.approved_at ?? row.answered_at ?? row.ignored_at;
}

const byTime = (a: string, b: string) => Date.parse(a) - Date.parse(b);

/** Open conversations first (newest first), then settled ones (latest settled first). */
export function arrangeHeldConversations(rows: HeldConversationRow[]): HeldConversationView[] {
  const views = rows.map(
    (row): HeldConversationView => ({
      id: row.id,
      label: `H${row.number}`,
      state: row.state,
      open: row.state === "held",
      clientName: row.organizations?.name || "Unknown client",
      heldAt: row.held_at,
      settledAt: settledAt(row),
      ticketId: row.ticket_id,
      texts: [...row.held_texts]
        .sort((a, b) => byTime(a.received_at, b.received_at))
        .map((text) => ({ id: text.id, fromNumber: text.from_number, body: text.body, receivedAt: text.received_at })),
      answers: [...row.held_answers]
        .sort((a, b) => byTime(a.answered_at, b.answered_at))
        .map((answer) => ({ id: answer.id, body: answer.body, answeredAt: answer.answered_at })),
    }),
  );
  const open = views.filter((view) => view.open).sort((a, b) => byTime(b.heldAt, a.heldAt));
  const settled = views
    .filter((view) => !view.open)
    .sort((a, b) => byTime(b.settledAt ?? b.heldAt, a.settledAt ?? a.heldAt));
  return [...open, ...settled];
}

/** Every open held conversation and the latest settled ones, via the admin's RLS session. */
export async function listHeldConversations(supabase: SupabaseClient): Promise<HeldConversationView[]> {
  const [open, settled] = await Promise.all([
    supabase.from("held_conversations").select(SELECT).eq("state", "held").order("held_at", { ascending: false }),
    supabase
      .from("held_conversations")
      .select(SELECT)
      .neq("state", "held")
      .order("held_at", { ascending: false })
      .limit(SETTLED_LIMIT),
  ]);
  if (open.error) throw safeOperationError("list open held conversations", open.error);
  if (settled.error) throw safeOperationError("list settled held conversations", settled.error);
  return arrangeHeldConversations([
    ...((open.data ?? []) as unknown as HeldConversationRow[]),
    ...((settled.data ?? []) as unknown as HeldConversationRow[]),
  ]);
}
