-- Answering a held text by SMS (#179, spec #176, ADR-0003).
--
-- Kyle's plain reply to a held-text alert, or `#H7 …`, texts his words to
-- the client from the Business number. No Ticket is made and the
-- conversation is marked answered.
--
-- 1. outbound_client_texts can record an answer to a held conversation
--    (kind 'answer', held_conversation_id instead of ticket_id), keyed by
--    the Relay reply's MessageSid (relay_provider_message_id), so a retry
--    of the same reply finds the earlier send instead of making a second.
-- 2. held_answers keeps each answer with its conversation for the admin
--    (admin read, service role writes), linked to its relay_replies row and
--    its outbound_client_texts send.
-- 3. desk_authorize_held_answer: the same checks as
--    desk_authorize_client_text, for the number that last texted in the
--    conversation.
-- 4. desk_confirm_client_text re-checks an answer's conversation instead of
--    a Ticket; everything else is unchanged.
-- 5. desk_answer_held_conversation: the reply's log row (outcome
--    'answered'), the answer, and the conversation marked answered, in one
--    transaction keyed by the reply's MessageSid. The desk calls it only
--    after the send was confirmed or its outcome is unknown.

alter table public.outbound_client_texts
  alter column ticket_id drop not null;
alter table public.outbound_client_texts
  add column if not exists held_conversation_id uuid
    references public.held_conversations (id) on delete cascade;
alter table public.outbound_client_texts
  add column if not exists relay_provider_message_id text;
alter table public.outbound_client_texts
  drop constraint if exists outbound_client_texts_relay_provider_message_id_key;
alter table public.outbound_client_texts
  add constraint outbound_client_texts_relay_provider_message_id_key unique (relay_provider_message_id);
alter table public.outbound_client_texts drop constraint if exists outbound_client_texts_kind_check;
alter table public.outbound_client_texts
  add constraint outbound_client_texts_kind_check check (kind in ('reply', 'done', 'answer'));
-- A Ticket text is about its Ticket; an answer is about its held
-- conversation and is keyed by Kyle's reply.
alter table public.outbound_client_texts drop constraint if exists outbound_client_texts_subject_check;
alter table public.outbound_client_texts
  add constraint outbound_client_texts_subject_check check (
    case
      when kind = 'answer' then
        ticket_id is null and held_conversation_id is not null and relay_provider_message_id is not null
      else
        ticket_id is not null and held_conversation_id is null
    end
  );

create index if not exists outbound_client_texts_held_conversation_id_idx
  on public.outbound_client_texts (held_conversation_id)
  where held_conversation_id is not null;

create table if not exists public.held_answers (
  id uuid primary key default gen_random_uuid(),
  held_conversation_id uuid not null references public.held_conversations (id) on delete cascade,
  -- The Relay reply that answered (its log row, outcome 'answered').
  relay_reply_id uuid not null references public.relay_replies (id) on delete cascade,
  -- Its send; outcome 'sending' there means it may not have arrived.
  outbound_client_text_id uuid references public.outbound_client_texts (id) on delete set null,
  body text not null,
  answered_at timestamptz not null,
  created_at timestamptz not null default timezone('utc', now()),
  constraint held_answers_relay_reply_id_key unique (relay_reply_id)
);

create index if not exists held_answers_conversation_answered_at_idx
  on public.held_answers (held_conversation_id, answered_at, created_at);

alter table public.held_answers enable row level security;
revoke all on table public.held_answers from anon, authenticated;
grant select on table public.held_answers to authenticated;
grant select, insert, delete on table public.held_answers to service_role;

drop policy if exists "Admins can read held answers" on public.held_answers;
create policy "Admins can read held answers"
  on public.held_answers
  for select
  to authenticated
  using (public.is_admin());

-- Authorize Kyle's answer to a held conversation, in one transaction. The
-- number is the one that most recently texted in the conversation.
-- out_status is:
--   'authorized'   out_to_number may be texted now; out_outbound_id is its
--                  outbound_client_texts row (kind 'answer');
--   'resumed'      this reply (p_provider_message_id) already has a send:
--                  out_outbound_id and out_outcome say how far it got, and
--                  nothing new is written;
--   'settled'      the conversation is approved or ignored;
--   'wrong_client' the conversation doesn't exist or isn't p_organization_id's;
--   'no_number'    the conversation has no texts;
--   'not_client_number', 'texting_off', 'opted_out' as
--                  desk_authorize_client_text.
-- The checks run under the per-number lock and the number's row lock.
create or replace function public.desk_authorize_held_answer(
  p_held_conversation_id uuid,
  p_organization_id uuid,
  p_provider_message_id text,
  p_at timestamptz
)
returns table (out_status text, out_to_number text, out_outbound_id uuid, out_outcome text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_conversation public.held_conversations%rowtype;
  v_number text;
  v_owner uuid;
  v_texting boolean;
  v_id uuid;
  v_earlier public.outbound_client_texts%rowtype;
begin
  select o.* into v_earlier
  from public.outbound_client_texts o
  where o.relay_provider_message_id = p_provider_message_id;
  if found then
    return query select 'resumed'::text, null::text, v_earlier.id, v_earlier.outcome;
    return;
  end if;

  select h.* into v_conversation
  from public.held_conversations h
  where h.id = p_held_conversation_id;
  if not found or v_conversation.organization_id <> p_organization_id then
    return query select 'wrong_client'::text, null::text, null::uuid, null::text;
    return;
  end if;
  if v_conversation.state not in ('held', 'answered') then
    return query select 'settled'::text, null::text, null::uuid, null::text;
    return;
  end if;

  select t.from_number into v_number
  from public.held_texts t
  where t.held_conversation_id = p_held_conversation_id
  order by t.received_at desc, t.created_at desc
  limit 1;
  if not found then
    return query select 'no_number'::text, null::text, null::uuid, null::text;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_number, 0));

  select c.organization_id, c.texting_enabled into v_owner, v_texting
  from public.contact_phone_numbers c
  where c.phone_e164 = v_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'not_client_number'::text, null::text, null::uuid, null::text;
    return;
  end if;
  if not v_texting then
    return query select 'texting_off'::text, null::text, null::uuid, null::text;
    return;
  end if;
  if public.sms_is_opted_out(v_number) then
    return query select 'opted_out'::text, null::text, null::uuid, null::text;
    return;
  end if;

  insert into public.outbound_client_texts
    (held_conversation_id, relay_provider_message_id, organization_id, to_number, kind, authorized_at)
  values (p_held_conversation_id, p_provider_message_id, p_organization_id, v_number, 'answer', p_at)
  on conflict (relay_provider_message_id) do nothing
  returning id into v_id;
  if v_id is null then
    -- A concurrent attempt of the same reply authorized it first.
    select o.* into v_earlier
    from public.outbound_client_texts o
    where o.relay_provider_message_id = p_provider_message_id;
    return query select 'resumed'::text, null::text, v_earlier.id, v_earlier.outcome;
    return;
  end if;

  return query select 'authorized'::text, v_number, v_id, 'authorized'::text;
end;
$$;

revoke execute on function public.desk_authorize_held_answer(uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_authorize_held_answer(uuid, uuid, text, timestamptz)
  to service_role;

-- As before (20261202210000), except the expected client is checked on the
-- row's subject: its Ticket, or for an answer its held conversation.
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
  if not (
    (v_row.ticket_id is not null and exists (
      select 1 from public.tickets t
      where t.id = v_row.ticket_id and t.organization_id = p_organization_id
    ))
    or (v_row.held_conversation_id is not null and exists (
      select 1 from public.held_conversations h
      where h.id = v_row.held_conversation_id and h.organization_id = p_organization_id
    ))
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

-- Record Kyle's answer, in one transaction keyed by his reply's
-- MessageSid: its relay_replies row (outcome 'answered', the
-- conversation), the answer in held_answers, and the conversation marked
-- answered if it is still held or answered (answered_at keeps the first
-- time). Returns false, writing nothing, when the reply is already logged.
create or replace function public.desk_answer_held_conversation(
  p_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_held_conversation_id uuid,
  p_body text,
  p_outbound_id uuid,
  p_at timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_claim_id uuid;
begin
  perform 1
  from public.held_conversations h
  where h.id = p_held_conversation_id
  for update;
  if not found then
    raise exception 'held conversation not found' using errcode = 'P0002';
  end if;

  insert into public.relay_replies
    (provider_message_id, body, received_at, outcome, held_conversation_id)
  values (p_provider_message_id, p_reply_text, p_received_at, 'answered', p_held_conversation_id)
  on conflict (provider_message_id) do nothing
  returning id into v_claim_id;
  if v_claim_id is null then
    return false;
  end if;

  insert into public.held_answers
    (held_conversation_id, relay_reply_id, outbound_client_text_id, body, answered_at)
  values (p_held_conversation_id, v_claim_id, p_outbound_id, p_body, p_at);

  update public.held_conversations h
  set state = 'answered',
      answered_at = coalesce(h.answered_at, p_at)
  where h.id = p_held_conversation_id
    and h.state in ('held', 'answered');

  return true;
end;
$$;

revoke execute on function public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz
) from public, anon, authenticated;
grant execute on function public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz
) to service_role;
