-- Unmatched texts (#172, GLOSSARY.md "Unmatched text").
--
-- 1. unmatched_texts records each text to the Business number from a number
--    not saved to any client: sender number, body, when it arrived, its
--    Twilio MessageSid, and its outcome (pending, assigned or ignored). It is
--    not a Ticket until Kyle assigns it to a client, which saves the number
--    to a contact and opens a Text Ticket (organization_id and ticket_id).
-- 2. relay_alerts can now be an "[unknown]" alert about an Unmatched text
--    instead of a Ticket: exactly one of ticket_id and unmatched_text_id.
-- 3. relay_replies can record IGNORE ("ignored") and the Unmatched text a
--    reply answered, plus two new rejection reasons.
-- 4. desk_assign_unmatched_texts does an assignment's writes in one
--    transaction: save the number to a contact, open the Text Ticket, move
--    every pending text from that number onto it, and link their inbound
--    texts. A failure leaves nothing behind, and a retry can't open a second
--    Ticket. The desk sends the welcome text and runs triage after commit.
--    Assignments are serialized per sender number (an advisory lock taken
--    before any row lock), so two assignments of texts from one number
--    can't deadlock on each other's pending rows.
-- 5. desk_ignore_unmatched_text_by_relay is Kyle's IGNORE Relay reply as
--    one transaction keyed by its MessageSid: the relay_replies row and
--    the dismissal commit together, and the MessageSid is checked first,
--    so a retried IGNORE (even after a newer "[unknown]" alert arrived)
--    changes nothing.
-- 6. desk_record_unmatched_text claims the text's MessageSid and records it
--    in one transaction, so an interrupted request never leaves a claim
--    with no Unmatched text (which a retry would skip as a duplicate). It
--    takes the assignment's per-number lock and re-checks whether the
--    number is now saved to a client ('matched': nothing written, the desk
--    routes it as a client text), so a text arriving during an assignment
--    is never left behind as pending.
--
-- Admin-only data (notes/decisions 4): admins may read unmatched_texts; only
-- the service role (the ticket desk) writes. Clients never see it.

create table if not exists public.unmatched_texts (
  id uuid primary key default gen_random_uuid(),
  provider_message_id text not null,
  from_number text not null check (from_number ~ '^\+[1-9][0-9]{7,14}$'),
  body text not null,
  received_at timestamptz not null default timezone('utc', now()),
  outcome text not null default 'pending'
    check (outcome in ('pending', 'assigned', 'ignored')),
  organization_id uuid references public.organizations (id) on delete set null,
  ticket_id uuid references public.tickets (id) on delete set null,
  resolved_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  constraint unmatched_texts_provider_message_id_key unique (provider_message_id),
  constraint unmatched_texts_resolved_at_check check ((outcome = 'pending') = (resolved_at is null))
);

create index if not exists unmatched_texts_pending_received_at_idx
  on public.unmatched_texts (received_at desc)
  where outcome = 'pending';

create index if not exists unmatched_texts_from_number_pending_idx
  on public.unmatched_texts (from_number, received_at)
  where outcome = 'pending';

alter table public.unmatched_texts enable row level security;

revoke all on table public.unmatched_texts from anon, authenticated;
grant select on table public.unmatched_texts to authenticated;

drop policy if exists "Admins can read unmatched texts" on public.unmatched_texts;
create policy "Admins can read unmatched texts"
  on public.unmatched_texts
  for select
  to authenticated
  using (public.is_admin());

-- "[unknown]" Relay alerts.
alter table public.relay_alerts alter column ticket_id drop not null;
alter table public.relay_alerts
  add column if not exists unmatched_text_id uuid
    references public.unmatched_texts (id) on delete cascade;
alter table public.relay_alerts drop constraint if exists relay_alerts_subject_check;
alter table public.relay_alerts
  add constraint relay_alerts_subject_check check (num_nonnulls(ticket_id, unmatched_text_id) = 1);

-- IGNORE replies and their rejections.
alter table public.relay_replies
  add column if not exists unmatched_text_id uuid
    references public.unmatched_texts (id) on delete set null;
alter table public.relay_replies drop constraint if exists relay_replies_outcome_check;
alter table public.relay_replies
  add constraint relay_replies_outcome_check
    check (outcome in ('relayed', 'split', 'ignored', 'rejected'));
alter table public.relay_replies drop constraint if exists relay_replies_reason_check;
alter table public.relay_replies
  add constraint relay_replies_reason_check check (
    reason in (
      'no_recent_alert',
      'unknown_ticket',
      'empty',
      'nothing_to_split',
      'no_admin_profile',
      'unmatched_text',
      'already_assigned',
      'unconfirmed_alert'
    )
  );

-- Assign a pending Unmatched text (and every other pending text from the
-- same number) to a client. p_titles maps each pending text's id to the
-- Ticket title the desk would give it (textTicketTitle); the oldest text
-- opens the Ticket and the rest join it as client messages. out_status is
-- 'assigned', 'not_found', 'assigned_already', 'ignored_already' or
-- 'number_taken' (the number is saved to another client).
-- out_saved_contact says whether the number was newly saved here, so the
-- desk knows to send the welcome text. The new Ticket's follow-up
-- (ticket_follow_ups, kind 'assignment', with the number to welcome when
-- it was newly saved) commits with it, and out_ticket is the new Ticket's
-- row with organizations.name, so the desk needs no read after the commit
-- that could fail and leave triage, the Notion task and the welcome
-- undone. Assigning again resumes that follow-up (the desk).
create or replace function public.desk_assign_unmatched_texts(
  p_unmatched_text_id uuid,
  p_organization_id uuid,
  p_contact_name text,
  p_titles jsonb,
  p_at timestamptz
)
returns table (out_status text, out_ticket_id uuid, out_saved_contact boolean, out_ticket jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_text public.unmatched_texts%rowtype;
  v_from_number text;
  v_owner uuid;
  v_saved boolean := false;
  v_ticket_id uuid;
  v_message_id uuid;
  v_pending record;
begin
  -- One assignment per sender number at a time, taken before any row lock:
  -- every assignment then locks that number's pending rows in one order.
  -- (from_number never changes, so reading it unlocked is safe.)
  select u.from_number into v_from_number
  from public.unmatched_texts u
  where u.id = p_unmatched_text_id;
  if not found then
    return query select 'not_found'::text, null::uuid, false, null::jsonb;
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_from_number, 0));

  select * into v_text
  from public.unmatched_texts u
  where u.id = p_unmatched_text_id
  for update;
  if not found then
    return query select 'not_found'::text, null::uuid, false, null::jsonb;
    return;
  end if;
  if v_text.outcome <> 'pending' then
    return query select (v_text.outcome || '_already')::text, null::uuid, false, null::jsonb;
    return;
  end if;

  -- Serialized with replace_contact_phones for this client.
  perform pg_advisory_xact_lock(
    hashtextextended('contact_phone_numbers:' || p_organization_id::text, 0)
  );

  select c.organization_id into v_owner
  from public.contact_phone_numbers c
  where c.phone_e164 = v_text.from_number;
  if found and v_owner <> p_organization_id then
    return query select 'number_taken'::text, null::uuid, false, null::jsonb;
    return;
  end if;
  if not found then
    insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
    values (p_organization_id, p_contact_name, v_text.from_number)
    on conflict (phone_e164) do nothing;
    if not found then
      -- Another client saved it a moment ago.
      return query select 'number_taken'::text, null::uuid, false, null::jsonb;
      return;
    end if;
    v_saved := true;
  end if;

  for v_pending in
    select u.id, u.provider_message_id, u.body, u.received_at
    from public.unmatched_texts u
    where u.from_number = v_text.from_number
      and u.outcome = 'pending'
    order by u.received_at, u.created_at, u.id
    for update
  loop
    if v_ticket_id is null then
      insert into public.tickets
        (organization_id, created_by, type, channel, status, priority, category,
          title, description, last_activity_at)
      values
        (p_organization_id, null, 'request', 'text', 'open', 'normal', null,
          coalesce(nullif(p_titles ->> v_pending.id::text, ''), 'Text message'),
          v_pending.body, p_at)
      returning id into v_ticket_id;
      v_message_id := null;
    else
      insert into public.ticket_messages
        (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
      values
        (v_ticket_id, p_organization_id, null, 'public', 'text', v_pending.body, false,
          v_pending.received_at)
      returning id into v_message_id;
    end if;

    -- Kyle's replies on the Ticket text this number.
    update public.inbound_texts i
    set ticket_id = v_ticket_id,
        message_id = v_message_id,
        opens_ticket = v_message_id is null
    where i.provider_message_id = v_pending.provider_message_id;

    update public.unmatched_texts u
    set outcome = 'assigned',
        organization_id = p_organization_id,
        ticket_id = v_ticket_id,
        resolved_at = p_at
    where u.id = v_pending.id;
  end loop;

  insert into public.ticket_follow_ups (ticket_id, kind, welcome_phone)
  values (v_ticket_id, 'assignment', case when v_saved then v_text.from_number end);

  return query
  select 'assigned'::text, v_ticket_id, v_saved,
    to_jsonb(t) || jsonb_build_object('organizations', jsonb_build_object('name', o.name))
  from public.tickets t
  join public.organizations o on o.id = t.organization_id
  where t.id = v_ticket_id;
end;
$$;

revoke execute on function public.desk_assign_unmatched_texts(uuid, uuid, text, jsonb, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_assign_unmatched_texts(uuid, uuid, text, jsonb, timestamptz)
  to service_role;

-- A text from a number not saved to any client, as one transaction: claim
-- its MessageSid in inbound_texts and record it as a pending Unmatched
-- text. out_status is:
--   'recorded'  claimed and recorded; out_unmatched_text is the new row;
--   'duplicate' the MessageSid was already claimed (a retried webhook), so
--               it is recorded and alerted once;
--   'matched'   the number is now saved to a client, so nothing is written
--               and the desk routes the text as a client text.
-- The desk looks the number up before calling this, and an assignment can
-- save the number and move that number's pending texts in between. So this
-- takes the same per-number lock as desk_assign_unmatched_texts and checks
-- contact_phone_numbers again under it: a text either lands before the
-- assignment (which then moves it) or sees the saved number.
create or replace function public.desk_record_unmatched_text(
  p_provider_message_id text,
  p_from_number text,
  p_body text,
  p_received_at timestamptz
)
returns table (out_status text, out_unmatched_text jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.unmatched_texts%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || p_from_number, 0));

  if exists (
    select 1 from public.inbound_texts i where i.provider_message_id = p_provider_message_id
  ) then
    return query select 'duplicate'::text, null::jsonb;
    return;
  end if;

  if exists (
    select 1 from public.contact_phone_numbers c where c.phone_e164 = p_from_number
  ) then
    return query select 'matched'::text, null::jsonb;
    return;
  end if;

  insert into public.inbound_texts (provider_message_id, from_number, received_at)
  values (p_provider_message_id, p_from_number, p_received_at)
  on conflict (provider_message_id) do nothing;
  if not found then
    return query select 'duplicate'::text, null::jsonb;
    return;
  end if;

  insert into public.unmatched_texts (provider_message_id, from_number, body, received_at)
  values (p_provider_message_id, p_from_number, p_body, p_received_at)
  returning * into v_row;

  return query select 'recorded'::text, to_jsonb(v_row);
end;
$$;

revoke execute on function public.desk_record_unmatched_text(text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_record_unmatched_text(text, text, text, timestamptz)
  to service_role;

-- Kyle's IGNORE Relay reply to an "[unknown]" alert, as one transaction
-- keyed by its MessageSid: when that MessageSid is already logged (a
-- retried webhook, which may now be routed to a newer alert) nothing
-- changes and the result is 'duplicate'. Otherwise the reply's
-- relay_replies row is written with its outcome and, only then, the
-- Unmatched text is dismissed:
--   'ignored'          pending (now ignored) or already ignored;
--   'already_assigned' Kyle assigned it to a client (rejected, unchanged);
--   'not_found'        no such Unmatched text (rejected).
-- An interrupted call leaves neither the row nor the dismissal.
create or replace function public.desk_ignore_unmatched_text_by_relay(
  p_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_unmatched_text_id uuid,
  p_at timestamptz
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_outcome text;
  v_claim_id uuid;
  v_result text;
begin
  -- The MessageSid first: a replay must not dismiss anything.
  if exists (
    select 1 from public.relay_replies r where r.provider_message_id = p_provider_message_id
  ) then
    return 'duplicate';
  end if;

  select u.outcome into v_outcome
  from public.unmatched_texts u
  where u.id = p_unmatched_text_id
  for update;

  v_result := case
    when v_outcome is null then 'not_found'
    when v_outcome = 'assigned' then 'already_assigned'
    else 'ignored'
  end;

  -- The row and its outcome; a concurrent duplicate loses here, before
  -- anything is dismissed.
  insert into public.relay_replies
    (provider_message_id, body, received_at, outcome, reason, unmatched_text_id)
  values (
    p_provider_message_id,
    p_reply_text,
    p_received_at,
    case when v_result = 'ignored' then 'ignored' else 'rejected' end,
    case v_result
      when 'not_found' then 'unmatched_text'
      when 'already_assigned' then 'already_assigned'
    end,
    case when v_outcome is null then null else p_unmatched_text_id end
  )
  on conflict (provider_message_id) do nothing
  returning id into v_claim_id;
  if v_claim_id is null then
    return 'duplicate';
  end if;

  if v_outcome = 'pending' then
    update public.unmatched_texts u
    set outcome = 'ignored',
        resolved_at = p_at
    where u.id = p_unmatched_text_id;
  end if;

  return v_result;
end;
$$;

revoke execute on function public.desk_ignore_unmatched_text_by_relay(text, text, timestamptz, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_ignore_unmatched_text_by_relay(text, text, timestamptz, uuid, timestamptz)
  to service_role;
