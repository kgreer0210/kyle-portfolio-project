-- Client setup: a per-number texting switch, and one atomic save.
--
-- texting_enabled (on by default): the desk sends the welcome text and any
-- other text only to numbers with texting on. Inbound texts from a number
-- with texting off still match its client.
--
-- replace_contact_phones makes a client's saved numbers exactly the given
-- list in one transaction, so a failed insert (for example a number another
-- client just claimed) rolls back the deletes and updates too. Saves for the
-- same client are serialized with an advisory lock, so two admins saving at
-- once can't leave numbers from both lists.

alter table public.contact_phone_numbers
  add column if not exists texting_enabled boolean not null default true;

create or replace function public.replace_contact_phones(
  p_organization_id uuid,
  p_numbers jsonb
)
returns table (welcome_phone text)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
begin
  -- One writer per client until this transaction ends.
  perform pg_advisory_xact_lock(
    hashtextextended('contact_phone_numbers:' || p_organization_id::text, 0)
  );

  -- Numbers to welcome: new ones with texting on, and saved ones whose
  -- texting was just turned on (the desk sends each number's welcome once).
  return query
  select w.phone_e164
  from jsonb_to_recordset(p_numbers) as w(contact_name text, phone_e164 text, texting_enabled boolean)
  where coalesce(w.texting_enabled, true)
    and not exists (
      select 1
      from public.contact_phone_numbers c
      where c.organization_id = p_organization_id
        and c.phone_e164 = w.phone_e164
        and c.texting_enabled
    );

  delete from public.contact_phone_numbers c
  where c.organization_id = p_organization_id
    and not exists (
      select 1
      from jsonb_to_recordset(p_numbers) as w(phone_e164 text)
      where w.phone_e164 = c.phone_e164
    );

  update public.contact_phone_numbers c
  set contact_name = w.contact_name,
      texting_enabled = coalesce(w.texting_enabled, true)
  from jsonb_to_recordset(p_numbers) as w(contact_name text, phone_e164 text, texting_enabled boolean)
  where c.organization_id = p_organization_id
    and c.phone_e164 = w.phone_e164
    and (
      c.contact_name is distinct from w.contact_name
      or c.texting_enabled is distinct from coalesce(w.texting_enabled, true)
    );

  -- A number saved to another client fails here with 23505, undoing it all.
  insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164, texting_enabled)
  select p_organization_id, w.contact_name, w.phone_e164, coalesce(w.texting_enabled, true)
  from jsonb_to_recordset(p_numbers) as w(contact_name text, phone_e164 text, texting_enabled boolean)
  where not exists (
    select 1
    from public.contact_phone_numbers c
    where c.organization_id = p_organization_id
      and c.phone_e164 = w.phone_e164
  );
end;
$$;

revoke execute on function public.replace_contact_phones(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.replace_contact_phones(uuid, jsonb) to service_role;

-- The server-side service-role client reads and writes these tables. Grant
-- it explicitly: new tables don't get default grants on every project.
grant select, insert, update, delete on table public.contact_phone_numbers to service_role;
grant select, insert, update, delete on table public.inbound_texts to service_role;
grant select, insert, update, delete on table public.organization_notion_links to service_role;
grant select, insert, update, delete on table public.ticket_notion_tasks to service_role;
grant select, insert, update, delete on table public.contact_phone_welcome_texts to service_role;
-- The consent and opt-out record is append-only: the desk inserts keyword
-- rows and reads through sms_is_opted_out, never updates or deletes.
grant select, insert on table public.sms_consents to service_role;
grant select, insert, update, delete on table public.unmatched_texts to service_role;
