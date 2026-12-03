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
--
-- Right before the Twilio call the desk re-checks the same things under the
-- same locks (desk_confirm_client_text), so a change that landed after the
-- authorization still stops the text, and the row becomes a short
-- reservation (outcome 'sending', sending_at). Until the desk records the
-- result, or for at most 60 seconds (far longer than the Twilio call's
-- timeout), replace_contact_phones refuses with 55006 (object_in_use) to
-- remove that number from the client or turn its texting off, and the
-- admin saves again a moment later. A database lock can't be held across
-- the Twilio call, so this is what covers the gap between the re-check and
-- the send. A STOP isn't refused (it must always be recorded); Twilio
-- Advanced Opt-Out blocks sends to a number once it has processed its STOP.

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

  -- A text to one of this client's numbers is being sent right now (its
  -- reservation, set by desk_confirm_client_text under the number's lock,
  -- which this save holds): don't remove the number or turn its texting
  -- off under it. The admin saves again in a moment.
  if exists (
    select 1
    from public.contact_phone_numbers c
    join public.outbound_client_texts o
      on o.to_number = c.phone_e164
     and o.organization_id = p_organization_id
     and o.outcome = 'sending'
     and o.sending_at >= now() - interval '60 seconds'
    where c.organization_id = p_organization_id
      and not exists (
        select 1
        from jsonb_to_recordset(p_numbers) as w(phone_e164 text, texting_enabled boolean)
        where w.phone_e164 = c.phone_e164
          and coalesce(w.texting_enabled, true)
      )
  ) then
    raise exception 'a text to this number is being sent' using errcode = '55006';
  end if;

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
  -- 'authorized', then 'sending' once re-checked right before the send
  -- (desk_confirm_client_text; 'revoked' if that re-check failed), then
  -- 'sent' with Twilio's SID, or 'not_sent'.
  outcome text not null default 'authorized'
    check (outcome in ('authorized', 'sending', 'revoked', 'sent', 'not_sent')),
  -- The reservation: while outcome is 'sending' and this is under 60
  -- seconds old, replace_contact_phones won't remove the number or turn its
  -- texting off.
  sending_at timestamptz,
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

-- Re-check an authorized text right before the Twilio call, under the same
-- per-number advisory lock and row lock: the Ticket is still the expected
-- client's, the number is still saved to that client with texting on, and
-- it hasn't texted STOP. out_status is 'confirmed' (the row is now the
-- 'sending' reservation; send to out_to_number), or why not: 'wrong_client'
-- (unknown or already-used authorization, or the Ticket isn't that
-- client's), 'not_client_number', 'texting_off', 'opted_out'. Anything but
-- 'confirmed' marks the row 'revoked', and the desk emails instead.
create or replace function public.desk_confirm_client_text(
  p_outbound_id uuid,
  p_organization_id uuid
)
returns table (out_status text, out_to_number text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.outbound_client_texts%rowtype;
  v_owner uuid;
  v_texting boolean;
  v_status text;
begin
  select o.* into v_row
  from public.outbound_client_texts o
  where o.id = p_outbound_id;
  if not found or v_row.organization_id <> p_organization_id then
    return query select 'wrong_client'::text, null::text;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_row.to_number, 0));

  -- Locked and read again under the number's lock: one confirmation per row.
  select o.* into v_row
  from public.outbound_client_texts o
  where o.id = p_outbound_id
  for update;
  if v_row.outcome <> 'authorized' then
    return query select 'wrong_client'::text, null::text;
    return;
  end if;

  select c.organization_id, c.texting_enabled into v_owner, v_texting
  from public.contact_phone_numbers c
  where c.phone_e164 = v_row.to_number
  for update;
  if not exists (
    select 1 from public.tickets t
    where t.id = v_row.ticket_id and t.organization_id = p_organization_id
  ) then
    v_status := 'wrong_client';
  elsif v_owner is null or v_owner <> p_organization_id then
    v_status := 'not_client_number';
  elsif not v_texting then
    v_status := 'texting_off';
  elsif public.sms_is_opted_out(v_row.to_number) then
    v_status := 'opted_out';
  else
    v_status := 'confirmed';
  end if;

  update public.outbound_client_texts o
  set outcome = case when v_status = 'confirmed' then 'sending' else 'revoked' end,
      sending_at = case when v_status = 'confirmed' then now() else null end
  where o.id = p_outbound_id;

  return query select v_status, case when v_status = 'confirmed' then v_row.to_number end;
end;
$$;

revoke execute on function public.desk_confirm_client_text(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.desk_confirm_client_text(uuid, uuid) to service_role;

-- The server-side service-role client reads and writes these tables. Grant
-- it explicitly: new tables don't get default grants on every project.
grant select, insert, update, delete on table public.contact_phone_numbers to service_role;
grant select, insert, update, delete on table public.inbound_texts to service_role;
grant select, insert, update, delete on table public.organization_notion_links to service_role;
grant select, insert, update, delete on table public.ticket_notion_tasks to service_role;
grant select, insert, update, delete on table public.contact_phone_welcome_texts to service_role;
grant select, insert, update, delete on table public.unmatched_texts to service_role;
