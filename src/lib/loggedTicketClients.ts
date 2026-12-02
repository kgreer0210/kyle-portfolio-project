import type { SupabaseClient } from "@supabase/supabase-js";
import type { SuggestionClient } from "@/lib/loggedTicketSuggestion";

/**
 * Every client the quick-add screen can log a Ticket for, with the contact
 * names the AI suggestion matches against. Admin-only: pass an admin
 * session or service-role client.
 */
export async function listQuickAddClients(supabase: SupabaseClient): Promise<SuggestionClient[]> {
  const [organizations, phones] = await Promise.all([
    supabase.from("organizations").select("id, name, primary_contact_name").order("name"),
    supabase.from("contact_phone_numbers").select("organization_id, contact_name"),
  ]);
  if (organizations.error) throw organizations.error;
  if (phones.error) throw phones.error;

  const contactsByOrganization = new Map<string, Set<string>>();
  const addContact = (organizationId: string, name: string | null) => {
    const trimmed = name?.trim();
    if (!trimmed) return;
    const names = contactsByOrganization.get(organizationId) ?? new Set<string>();
    names.add(trimmed);
    contactsByOrganization.set(organizationId, names);
  };

  for (const row of organizations.data ?? []) {
    addContact(row.id, row.primary_contact_name);
  }
  for (const row of phones.data ?? []) {
    addContact(row.organization_id, row.contact_name);
  }

  return (organizations.data ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    contactNames: [...(contactsByOrganization.get(row.id) ?? [])],
  }));
}
