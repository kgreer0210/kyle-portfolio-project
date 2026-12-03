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
-- once can't leave numbers from both lists. Before that it takes the
-- per-number lock (the key every desk function uses for a number) for each
-- number it saves or removes, in one sorted order, so it can't interleave
-- with an outbound text's authorization or a text's intake for that number.
--
-- Outbound texts to clients (Kyle's replies and the Done notice on a Text
-- Ticket) are authorized by desk_authorize_client_text in one call: under
-- the per-number lock and the number's row lock it checks the Ticket is
-- the expected client's, the number that last texted about it is still
-- saved to that client with texting on and not opted out, and records the
-- send in outbound_client_texts. A reassignment, a removal, turning texting
-- off or a STOP lands wholly before (the text isn't authorized and the
-- client is emailed) or after (the text was authorized while the number
-- was that client's).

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
  -- Every number this save adds, changes or removes, locked in one sorted
  -- order before the per-client lock (as desk_assign_unmatched_texts takes
  -- the number's lock before the client's), so the locks can't deadlock.
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || n.phone_e164, 0))
  from (
    select w.phone_e164
    from jsonb_to_recordset(p_numbers) as w(phone_e164 text)
    union
    select c.phone_e164
    from public.contact_phone_numbers c
    where c.organization_id = p_organization_id
  ) n
  order by n.phone_e164;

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

-- Every text the desk sends a client about a Ticket, as authorized: what
-- went to which number for which client. Service role only.
create table if not exists public.outbound_client_texts (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets (id) on delete cascade,
  organization_id uuid not null references public.organizations (id) on delete cascade,
  to_number text not null check (to_number ~ '^\+[1-9][0-9]{7,14}$'),
  kind text not null check (kind in ('reply', 'done')),
  authorized_at timestamptz not null,
  -- Set after the send: 'sent' with Twilio's SID, or 'not_sent'.
  outcome text not null default 'authorized' check (outcome in ('authorized', 'sent', 'not_sent')),
  provider_message_id text,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists outbound_client_texts_ticket_id_idx
  on public.outbound_client_texts (ticket_id);

alter table public.outbound_client_texts enable row level security;
revoke all on table public.outbound_client_texts from anon, authenticated;
grant select, insert, update on table public.outbound_client_texts to service_role;

-- Authorize a text to a Ticket's client, in one transaction. The number is
-- the one that most recently texted about the Ticket. out_status is:
--   'authorized'   out_to_number may be texted now; out_outbound_id is its
--                  outbound_client_texts row;
--   'wrong_client' the Ticket doesn't exist or isn't p_organization_id's;
--   'no_number'    nobody has texted about the Ticket;
--   'not_client_number' the number is no longer saved to that client;
--   'texting_off'  the number is saved with texting off;
--   'opted_out'    the number texted STOP (sms_is_opted_out).
-- The checks run under the per-number lock and the number's row lock
-- (FOR UPDATE), which replace_contact_phones, desk_assign_unmatched_texts
-- and desk_record_text_keyword also take, so none of them can change the
-- answer between the checks and the record.
create or replace function public.desk_authorize_client_text(
  p_ticket_id uuid,
  p_organization_id uuid,
  p_kind text,
  p_at timestamptz
)
returns table (out_status text, out_to_number text, out_outbound_id uuid)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_ticket_org uuid;
  v_number text;
  v_owner uuid;
  v_texting boolean;
  v_id uuid;
begin
  select t.organization_id into v_ticket_org
  from public.tickets t
  where t.id = p_ticket_id;
  if not found or v_ticket_org <> p_organization_id then
    return query select 'wrong_client'::text, null::text, null::uuid;
    return;
  end if;

  select i.from_number into v_number
  from public.inbound_texts i
  where i.ticket_id = p_ticket_id
  order by i.received_at desc, i.created_at desc
  limit 1;
  if not found then
    return query select 'no_number'::text, null::text, null::uuid;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_number, 0));

  select c.organization_id, c.texting_enabled into v_owner, v_texting
  from public.contact_phone_numbers c
  where c.phone_e164 = v_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'not_client_number'::text, null::text, null::uuid;
    return;
  end if;
  if not v_texting then
    return query select 'texting_off'::text, null::text, null::uuid;
    return;
  end if;
  if public.sms_is_opted_out(v_number) then
    return query select 'opted_out'::text, null::text, null::uuid;
    return;
  end if;

  insert into public.outbound_client_texts (ticket_id, organization_id, to_number, kind, authorized_at)
  values (p_ticket_id, p_organization_id, v_number, p_kind, p_at)
  returning id into v_id;

  return query select 'authorized'::text, v_number, v_id;
end;
$$;

revoke execute on function public.desk_authorize_client_text(uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_authorize_client_text(uuid, uuid, text, timestamptz)
  to service_role;

-- The server-side service-role client reads and writes these tables. Grant
-- it explicitly: new tables don't get default grants on every project.
grant select, insert, update, delete on table public.contact_phone_numbers to service_role;
grant select, insert, update, delete on table public.inbound_texts to service_role;
grant select, insert, update, delete on table public.organization_notion_links to service_role;
grant select, insert, update, delete on table public.ticket_notion_tasks to service_role;
grant select, insert, update, delete on table public.contact_phone_welcome_texts to service_role;
grant select, insert, update, delete on table public.unmatched_texts to service_role;
