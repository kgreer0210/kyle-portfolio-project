import type { Metadata } from "next";
import Link from "next/link";
import { formatDateTime } from "@/lib/crm";
import { requireAdminUser } from "@/lib/auth";
import UnmatchedTextActions from "./UnmatchedTextActions";

export const metadata: Metadata = { title: "Unmatched texts" };

/**
 * Pending Unmatched texts: texts to the Business number from numbers not
 * saved to any client. Assigning one saves the number to a contact and opens
 * a Ticket; ignoring one dismisses it. Admin-only (RLS).
 */
export default async function UnmatchedTextsPage() {
  const { supabase } = await requireAdminUser();
  const [texts, organizations] = await Promise.all([
    supabase
      .from("unmatched_texts")
      .select("id, from_number, body, received_at")
      .eq("outcome", "pending")
      .order("received_at", { ascending: false })
      .limit(100),
    supabase.from("organizations").select("id, name").order("name"),
  ]);
  if (texts.error) throw texts.error;
  if (organizations.error) throw organizations.error;

  const pending = (texts.data ?? []) as Array<{
    id: string;
    from_number: string;
    body: string;
    received_at: string;
  }>;
  const clients = (organizations.data ?? []) as Array<{ id: string; name: string }>;

  return (
    <main className="mx-auto max-w-4xl space-y-6">
      <div>
        <Link href="/admin/tickets" className="text-sm text-text-secondary hover:text-white">
          ← Tickets
        </Link>
        <h2 className="mt-3 text-3xl font-semibold text-white">Unmatched texts</h2>
        <p className="mt-2 text-sm leading-6 text-text-secondary">
          Texts from numbers not saved to any client. Assign one to save the number and open a
          ticket, or ignore it. You can also reply IGNORE to its alert.
        </p>
      </div>

      {pending.length === 0 ? (
        <div className="admin-panel p-8 text-sm text-text-secondary">No pending texts.</div>
      ) : (
        <ul className="space-y-4">
          {pending.map((text) => (
            <li key={text.id} className="admin-panel p-5 sm:p-6">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-semibold text-white">{text.from_number}</p>
                <p className="text-xs text-text-secondary">{formatDateTime(text.received_at)}</p>
              </div>
              <p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-text-primary">
                {text.body}
              </p>
              <UnmatchedTextActions unmatchedTextId={text.id} clients={clients} />
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
