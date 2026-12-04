-- Held-text answer fixes, council round 2 (spec #176, ADR-0003).
--
-- 1. held_texts.seq: insertion order. Whether a client texted again after
--    an answer was authorized is told by it, never by received_at (the
--    app server's clock).
-- 2. outbound_client_texts.relay_reply_text and answer_body: Kyle's whole
--    Relay reply and the answer in it, so the daily backstop can settle an
--    answer whose every delivery died (desk_list_stale_held_answers,
--    desk_settle_stale_held_answer). desk_release_held_answer gives back a
--    send its attempt never confirmed, so the reply's next delivery
--    authorizes afresh.
-- 3. Every Relay-reply write is fenced on the reply's MessageSid: a
--    transaction advisory lock ('relay_reply:<MessageSid>'), always taken
--    before any other lock, then a refusal when another path already
--    claimed it (its relay_replies row, or a live or sent answer send).
--    desk_record_relay_reply is the fenced insert for a rejected reply.
--    desk_authorize_held_answer says 'other_conversation' (and which) for
--    a send naming another conversation, and 'duplicate' for a logged
--    reply.
-- 4. desk_confirm_client_text reads an answer's conversation under the
--    client's intake lock and the conversation's row, in
--    desk_hold_client_text's order (number lock, number's row, intake
--    lock, conversation row; the send's own row sits before the number's
--    row and only send functions lock it).
-- 5. desk_answer_held_conversation, finding the conversation approved (the
--    approve landed while the answer was in flight), also posts the answer
--    as Kyle's public message on its Ticket. Nothing is sent again.

alter table public.held_texts
  add column if not exists seq bigint generated always as identity;
create index if not exists held_texts_conversation_seq_idx
  on public.held_texts (held_conversation_id, seq);

alter table public.outbound_client_texts
  add column if not exists relay_reply_text text,
  add column if not exists answer_body text;

-- The release deletes an unconfirmed answer send (desk_release_held_answer).
grant delete on table public.outbound_client_texts to service_role;

-- The per-MessageSid lock every Relay-reply write takes first.
create or replace function public.desk_lock_relay_reply(p_provider_message_id text)
returns void
language sql
security invoker
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('relay_reply:' || p_provider_message_id, 0));
$$;

-- Take the reply's lock; true when another path already claimed the reply:
-- it is logged, or an answer send for it is live or went out. A revoked or
-- not-sent answer send claims nothing (the reply then goes where its new
-- state says, or is rejected).
create or replace function public.desk_fence_relay_reply(p_provider_message_id text)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform public.desk_lock_relay_reply(p_provider_message_id);
  return exists (
    select 1 from public.relay_replies r where r.provider_message_id = p_provider_message_id
  ) or exists (
    select 1 from public.outbound_client_texts o
    where o.relay_provider_message_id = p_provider_message_id
      and o.kind = 'answer'
      and o.outcome in ('authorized', 'sending', 'sent')
  );
end;
$$;

revoke execute on function public.desk_lock_relay_reply(text) from public, anon, authenticated;
grant execute on function public.desk_lock_relay_reply(text) to service_role;
revoke execute on function public.desk_fence_relay_reply(text) from public, anon, authenticated;
grant execute on function public.desk_fence_relay_reply(text) to service_role;

-- A rejected Relay reply's log row, fenced: false, writing nothing, when
-- the reply is already claimed.
create or replace function public.desk_record_relay_reply(
  p_provider_message_id text,
  p_body text,
  p_received_at timestamptz,
  p_outcome text,
  p_reason text,
  p_ticket_id uuid,
  p_message_id uuid,
  p_unmatched_text_id uuid,
  p_held_conversation_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if public.desk_fence_relay_reply(p_provider_message_id) then
    return false;
  end if;
  insert into public.relay_replies
    (provider_message_id, body, received_at, outcome, reason, ticket_id, message_id,
     unmatched_text_id, held_conversation_id)
  values
    (p_provider_message_id, p_body, p_received_at, p_outcome, p_reason, p_ticket_id, p_message_id,
     p_unmatched_text_id, p_held_conversation_id)
  on conflict (provider_message_id) do nothing
  returning id into v_id;
  return v_id is not null;
end;
$$;

revoke execute on function public.desk_record_relay_reply(
  text, text, timestamptz, text, text, uuid, uuid, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.desk_record_relay_reply(
  text, text, timestamptz, text, text, uuid, uuid, uuid, uuid
) to service_role;

-- As 20261204170000, except: the reply's lock first; 'duplicate' for a
-- logged reply; 'other_conversation' (out_held_conversation_id) for a send
-- naming another conversation; the newest held text by insertion order;
-- Kyle's reply and the answer kept on the send. The new parameters have
-- defaults, so the old four-argument form is dropped (not overloaded).
drop function if exists public.desk_authorize_held_answer(uuid, uuid, text, timestamptz);
create function public.desk_authorize_held_answer(
  p_held_conversation_id uuid,
  p_organization_id uuid,
  p_provider_message_id text,
  p_at timestamptz,
  p_reply_text text default null,
  p_body text default null
)
returns table (
  out_status text,
  out_to_number text,
  out_outbound_id uuid,
  out_outcome text,
  out_authorized_at timestamptz,
  out_sending_at timestamptz,
  out_held_conversation_id uuid
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_conversation public.held_conversations%rowtype;
  v_number text;
  v_latest_text uuid;
  v_owner uuid;
  v_texting boolean;
  v_id uuid;
  v_earlier public.outbound_client_texts%rowtype;
begin
  perform public.desk_lock_relay_reply(p_provider_message_id);

  if exists (
    select 1 from public.relay_replies r where r.provider_message_id = p_provider_message_id
  ) then
    return query select 'duplicate'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz, null::uuid;
    return;
  end if;

  -- Under the reply's lock, so no concurrent attempt can insert one now.
  select o.* into v_earlier
  from public.outbound_client_texts o
  where o.relay_provider_message_id = p_provider_message_id;
  if found then
    -- This reply's send is about one conversation only: say which.
    if v_earlier.held_conversation_id is distinct from p_held_conversation_id then
      return query select 'other_conversation'::text, null::text, null::uuid, null::text,
        null::timestamptz, null::timestamptz, v_earlier.held_conversation_id;
      return;
    end if;
    return query select 'resumed'::text, null::text, v_earlier.id, v_earlier.outcome,
      v_earlier.authorized_at, v_earlier.sending_at, null::uuid;
    return;
  end if;

  select h.* into v_conversation
  from public.held_conversations h
  where h.id = p_held_conversation_id;
  if not found or v_conversation.organization_id <> p_organization_id then
    return query select 'wrong_client'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz, null::uuid;
    return;
  end if;
  if v_conversation.state not in ('held', 'answered') then
    return query select 'settled'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz, null::uuid;
    return;
  end if;

  -- The last one inserted, never the latest by the app's clock.
  select t.id, t.from_number into v_latest_text, v_number
  from public.held_texts t
  where t.held_conversation_id = p_held_conversation_id
  order by t.seq desc
  limit 1;
  if not found then
    return query select 'no_number'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz, null::uuid;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_number, 0));

  select c.organization_id, c.texting_enabled into v_owner, v_texting
  from public.contact_phone_numbers c
  where c.phone_e164 = v_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'not_client_number'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz, null::uuid;
    return;
  end if;
  if not v_texting then
    return query select 'texting_off'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz, null::uuid;
    return;
  end if;
  if public.sms_is_opted_out(v_number) then
    return query select 'opted_out'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz, null::uuid;
    return;
  end if;

  insert into public.outbound_client_texts
    (held_conversation_id, relay_provider_message_id, organization_id, to_number, kind, authorized_at,
     latest_held_text_id, relay_reply_text, answer_body)
  values (p_held_conversation_id, p_provider_message_id, p_organization_id, v_number, 'answer', p_at,
          v_latest_text, p_reply_text, p_body)
  returning id into v_id;

  return query select 'authorized'::text, v_number, v_id, 'authorized'::text, p_at,
    null::timestamptz, null::uuid;
end;
$$;

revoke execute on function public.desk_authorize_held_answer(uuid, uuid, text, timestamptz, text, text)
  from public, anon, authenticated;
grant execute on function public.desk_authorize_held_answer(uuid, uuid, text, timestamptz, text, text)
  to service_role;

-- Give back an answer send its attempt never confirmed (it failed before
-- the gateway call): removed only while still 'authorized', under the
-- reply's lock, so the reply's next delivery authorizes afresh. True when
-- it was removed.
create or replace function public.desk_release_held_answer(p_outbound_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_sid text;
  v_id uuid;
begin
  select o.relay_provider_message_id into v_sid
  from public.outbound_client_texts o
  where o.id = p_outbound_id and o.kind = 'answer';
  if not found then
    return false;
  end if;
  perform public.desk_lock_relay_reply(v_sid);
  delete from public.outbound_client_texts o
  where o.id = p_outbound_id and o.outcome = 'authorized'
  returning o.id into v_id;
  return v_id is not null;
end;
$$;

revoke execute on function public.desk_release_held_answer(uuid) from public, anon, authenticated;
grant execute on function public.desk_release_held_answer(uuid) to service_role;

-- As 20261204170000, except: for an answer, after the number's lock, the
-- send's row and the number's row, the client's intake lock and the
-- conversation's row (desk_hold_client_text's order), so the state it
-- checks can't change before the send is reserved.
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
  v_state text;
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
    return query select 'already_started'::text, null::text;
    return;
  end if;

  select c.organization_id, c.texting_enabled into v_owner, v_texting
  from public.contact_phone_numbers c
  where c.phone_e164 = v_row.to_number
  for update;

  if v_row.kind = 'answer' then
    perform pg_advisory_xact_lock(hashtextextended('text_intake:' || v_row.organization_id::text, 0));
    select h.state into v_state
    from public.held_conversations h
    where h.id = v_row.held_conversation_id
      and h.organization_id = p_organization_id
    for update;
  end if;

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
  elsif v_row.kind = 'answer' and v_state not in ('held', 'answered') then
    -- Approved or ignored since the answer was authorized.
    v_status := 'revoked';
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

-- As 20261204170000, except: the reply's lock first; a held text newer
-- than the one recorded at authorization is told by insertion order
-- (held_texts.seq, strictly greater); and when the conversation is
-- approved (the approve landed while the answer was in flight) the answer
-- is also posted as Kyle's (p_author_id) public message on its Ticket, and
-- linked from the reply's row. With no author it isn't posted. Nothing is
-- sent here. p_author_id has a default, so the old seven-argument form is
-- dropped (not overloaded).
drop function if exists public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz
);
create function public.desk_answer_held_conversation(
  p_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_held_conversation_id uuid,
  p_body text,
  p_outbound_id uuid,
  p_at timestamptz,
  p_author_id uuid default null
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_organization_id uuid;
  v_conversation public.held_conversations%rowtype;
  v_claim_id uuid;
  v_seen_seq bigint;
  v_newer boolean := false;
  v_message_id uuid;
begin
  perform public.desk_lock_relay_reply(p_provider_message_id);

  -- organization_id never changes, so reading it unlocked is safe.
  select h.organization_id into v_organization_id
  from public.held_conversations h
  where h.id = p_held_conversation_id;
  if not found then
    raise exception 'held conversation not found' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || v_organization_id::text, 0));

  select h.* into v_conversation
  from public.held_conversations h
  where h.id = p_held_conversation_id
  for update;

  insert into public.relay_replies
    (provider_message_id, body, received_at, outcome, held_conversation_id)
  values (p_provider_message_id, p_reply_text, p_received_at, 'answered', p_held_conversation_id)
  on conflict (provider_message_id) do nothing
  returning id into v_claim_id;
  if v_claim_id is null then
    return 'duplicate';
  end if;

  insert into public.held_answers
    (held_conversation_id, relay_reply_id, outbound_client_text_id, body, answered_at)
  values (p_held_conversation_id, v_claim_id, p_outbound_id, p_body, p_at);

  select t.seq into v_seen_seq
  from public.outbound_client_texts o
  join public.held_texts t on t.id = o.latest_held_text_id
  where o.id = p_outbound_id;
  if found then
    v_newer := exists (
      select 1 from public.held_texts t
      where t.held_conversation_id = p_held_conversation_id
        and t.seq > v_seen_seq
    );
  end if;

  if v_conversation.state in ('held', 'answered') and not v_newer then
    update public.held_conversations h
    set state = 'answered',
        answered_at = coalesce(h.answered_at, p_at)
    where h.id = p_held_conversation_id;
    return 'answered';
  end if;

  if v_conversation.state = 'approved' and v_conversation.ticket_id is not null and p_author_id is not null then
    insert into public.ticket_messages
      (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values
      (v_conversation.ticket_id, v_organization_id, p_author_id, 'public', 'text', p_body, false, p_at)
    returning id into v_message_id;
    update public.relay_replies r
    set ticket_id = v_conversation.ticket_id,
        message_id = v_message_id
    where r.id = v_claim_id;
    update public.tickets t
    set last_activity_at = greatest(t.last_activity_at, p_at)
    where t.id = v_conversation.ticket_id;
  end if;

  return v_conversation.state;
end;
$$;

revoke execute on function public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz, uuid
) from public, anon, authenticated;
grant execute on function public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz, uuid
) to service_role;

-- The daily backstop's list: answer sends still 'authorized' or 'sending'
-- since before p_before (past the send reservation) whose reply was never
-- logged.
create or replace function public.desk_list_stale_held_answers(p_before timestamptz)
returns table (out_outbound_id uuid)
language sql
stable
security invoker
set search_path = ''
as $$
  select o.id
  from public.outbound_client_texts o
  where o.kind = 'answer'
    and o.outcome in ('authorized', 'sending')
    and coalesce(o.sending_at, o.authorized_at) < p_before
    and not exists (
      select 1 from public.relay_replies r where r.provider_message_id = o.relay_provider_message_id
    )
  order by o.authorized_at, o.id;
$$;

revoke execute on function public.desk_list_stale_held_answers(timestamptz) from public, anon, authenticated;
grant execute on function public.desk_list_stale_held_answers(timestamptz) to service_role;

-- Settle one stale answer send, under the reply's lock, if it is still
-- stale and unlogged ('skipped' otherwise). Never confirmed: revoked, and
-- the reply logged rejected ('held_not_sendable'): 'not_sent'. Cut off
-- mid-send: recorded as an answer (desk_answer_held_conversation:
-- answered unless the client texted again; on the Ticket if approved):
-- 'uncertain'. out_state is the conversation's state after it. Nothing is
-- ever sent.
create or replace function public.desk_settle_stale_held_answer(
  p_outbound_id uuid,
  p_before timestamptz,
  p_author_id uuid,
  p_at timestamptz
)
returns table (out_status text, out_held_conversation_id uuid, out_state text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_sid text;
  v_row public.outbound_client_texts%rowtype;
  v_state text;
begin
  select o.relay_provider_message_id into v_sid
  from public.outbound_client_texts o
  where o.id = p_outbound_id and o.kind = 'answer';
  if not found then
    return query select 'skipped'::text, null::uuid, null::text;
    return;
  end if;
  perform public.desk_lock_relay_reply(v_sid);

  select o.* into v_row
  from public.outbound_client_texts o
  where o.id = p_outbound_id
  for update;
  if v_row.outcome not in ('authorized', 'sending')
    or coalesce(v_row.sending_at, v_row.authorized_at) >= p_before
    or exists (select 1 from public.relay_replies r where r.provider_message_id = v_sid)
  then
    return query select 'skipped'::text, null::uuid, null::text;
    return;
  end if;

  if v_row.outcome = 'authorized' then
    update public.outbound_client_texts o
    set outcome = 'revoked',
        sending_at = null
    where o.id = p_outbound_id;
    insert into public.relay_replies
      (provider_message_id, body, received_at, outcome, reason, held_conversation_id)
    values
      (v_sid, coalesce(v_row.relay_reply_text, v_row.answer_body, ''), v_row.authorized_at, 'rejected',
        'held_not_sendable', v_row.held_conversation_id);
    select h.state into v_state from public.held_conversations h where h.id = v_row.held_conversation_id;
    return query select 'not_sent'::text, v_row.held_conversation_id, v_state;
    return;
  end if;

  v_state := public.desk_answer_held_conversation(
    v_sid,
    coalesce(v_row.relay_reply_text, v_row.answer_body, ''),
    v_row.authorized_at,
    v_row.held_conversation_id,
    coalesce(v_row.answer_body, ''),
    p_outbound_id,
    p_at,
    p_author_id
  );
  return query select 'uncertain'::text, v_row.held_conversation_id, v_state;
end;
$$;

revoke execute on function public.desk_settle_stale_held_answer(uuid, timestamptz, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_settle_stale_held_answer(uuid, timestamptz, uuid, timestamptz)
  to service_role;

-- The other Relay-reply writes, each as before (20261202190000,
-- 20261202200000, 20261204130000, 20261204160000) with the fence first:
-- refused, as a duplicate, when the reply is already claimed.

create or replace function public.desk_post_relay_reply(
  p_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_ticket_id uuid,
  p_author_id uuid,
  p_body text,
  p_at timestamptz
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_organization_id uuid;
  v_claim_id uuid;
  v_message_id uuid;
begin
  -- Fenced on the reply's MessageSid, before any other lock.
  if public.desk_fence_relay_reply(p_provider_message_id) then
    return null;
  end if;

  select t.organization_id into v_organization_id
  from public.tickets t
  where t.id = p_ticket_id
  for update;
  if not found then
    raise exception 'ticket not found' using errcode = 'P0002';
  end if;

  insert into public.relay_replies (provider_message_id, body, received_at, outcome, ticket_id)
  values (p_provider_message_id, p_reply_text, p_received_at, 'relayed', p_ticket_id)
  on conflict (provider_message_id) do nothing
  returning id into v_claim_id;
  if v_claim_id is null then
    return null;
  end if;

  insert into public.ticket_messages
    (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
  values
    (p_ticket_id, v_organization_id, p_author_id, 'public', 'text', p_body, false, p_at)
  returning id into v_message_id;

  update public.relay_replies r
  set message_id = v_message_id
  where r.id = v_claim_id;

  update public.tickets t
  set last_activity_at = p_at
  where t.id = p_ticket_id;

  return v_message_id;
end;
$$;

create or replace function public.desk_split_text(
  p_relay_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_message_id uuid,
  p_from_ticket_id uuid,
  p_title text,
  p_author_id uuid,
  p_reply_body text,
  p_at timestamptz
)
returns table (ticket_id uuid, ticket_number bigint, reply_message_id uuid, out_ticket jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_from_number bigint;
  v_organization_id uuid;
  v_body text;
  v_claim_id uuid;
  v_ticket public.tickets%rowtype;
  v_ticket_id uuid;
  v_ticket_number bigint;
  v_reply_message_id uuid;
begin
  -- Fenced on the reply's MessageSid, before any other lock.
  if public.desk_fence_relay_reply(p_relay_provider_message_id) then
    return;
  end if;

  if p_reply_body is not null and p_author_id is null then
    raise exception 'a split reply needs an author' using errcode = '22004';
  end if;

  select t.number into v_from_number
  from public.tickets t
  where t.id = p_from_ticket_id
  for update;
  if not found then
    return;
  end if;

  perform 1
  from public.inbound_texts i
  where i.message_id = p_message_id
    and i.ticket_id = p_from_ticket_id
    and not i.opens_ticket
  for update;
  if not found then
    return;
  end if;

  select m.organization_id, m.body into v_organization_id, v_body
  from public.ticket_messages m
  where m.id = p_message_id
    and m.ticket_id = p_from_ticket_id
  for update;
  if not found then
    return;
  end if;

  -- The claim, last of the checks: nothing is written unless it is new.
  insert into public.relay_replies (provider_message_id, body, received_at, outcome)
  values (p_relay_provider_message_id, p_reply_text, p_received_at, 'split')
  on conflict (provider_message_id) do nothing
  returning id into v_claim_id;
  if v_claim_id is null then
    return;
  end if;

  insert into public.tickets
    (organization_id, created_by, type, channel, status, priority, category, title, description, last_activity_at)
  values
    (v_organization_id, null, 'request', 'text', 'open', 'normal', null, p_title, v_body, p_at)
  returning * into v_ticket;
  v_ticket_id := v_ticket.id;
  v_ticket_number := v_ticket.number;

  update public.ticket_messages m
  set ticket_id = v_ticket_id
  where m.id = p_message_id;

  -- The text now opens the new Ticket, so it can't be split off again.
  update public.inbound_texts i
  set ticket_id = v_ticket_id,
      opens_ticket = true
  where i.message_id = p_message_id;

  insert into public.ticket_messages
    (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
  values
    (p_from_ticket_id, v_organization_id, null, 'internal', 'text',
      format('Split into #%s.', v_ticket_number), true, p_at),
    (v_ticket_id, v_organization_id, null, 'internal', 'text',
      format('Split from #%s.', v_from_number), true, p_at);

  if p_reply_body is not null then
    insert into public.ticket_messages
      (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values
      (v_ticket_id, v_organization_id, p_author_id, 'public', 'text', p_reply_body, false, p_at)
    returning id into v_reply_message_id;
  end if;

  update public.relay_replies r
  set ticket_id = v_ticket_id,
      message_id = v_reply_message_id
  where r.id = v_claim_id;

  insert into public.ticket_follow_ups (ticket_id, kind, split_from_ticket_id, reply_message_id)
  values (v_ticket_id, 'split', p_from_ticket_id, v_reply_message_id);

  return query
  select v_ticket_id, v_ticket_number, v_reply_message_id,
    to_jsonb(v_ticket) || jsonb_build_object('organizations', jsonb_build_object('name', o.name))
  from public.organizations o
  where o.id = v_organization_id;
end;
$$;

create or replace function public.desk_approve_held_conversation(
  p_held_conversation_id uuid,
  p_relay_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_settled_by uuid,
  p_titles jsonb,
  p_author_id uuid,
  p_reply_body text,
  p_at timestamptz
)
returns table (out_status text, out_ticket jsonb, out_reply_message_id uuid)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_organization_id uuid;
  v_conversation public.held_conversations%rowtype;
  v_claim_id uuid;
  v_ticket public.tickets%rowtype;
  v_message_id uuid;
  v_reply_message_id uuid;
  v_held record;
begin
  -- Fenced on the reply's MessageSid, before any other lock.
  if p_relay_provider_message_id is not null
    and public.desk_fence_relay_reply(p_relay_provider_message_id) then
    return query select 'duplicate'::text, null::jsonb, null::uuid;
    return;
  end if;

  if p_reply_body is not null and p_author_id is null then
    raise exception 'an approval reply needs an author' using errcode = '22004';
  end if;
  if p_relay_provider_message_id is not null and p_reply_text is null then
    raise exception 'a Relay approval needs its reply text' using errcode = '22004';
  end if;

  -- organization_id never changes, so reading it unlocked is safe.
  select h.organization_id into v_organization_id
  from public.held_conversations h
  where h.id = p_held_conversation_id;
  if not found then
    return query select 'not_found'::text, null::jsonb, null::uuid;
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || v_organization_id::text, 0));

  select h.* into v_conversation
  from public.held_conversations h
  where h.id = p_held_conversation_id
  for update;
  if not found then
    return query select 'not_found'::text, null::jsonb, null::uuid;
    return;
  end if;

  if p_relay_provider_message_id is not null and exists (
    select 1 from public.relay_replies r where r.provider_message_id = p_relay_provider_message_id
  ) then
    return query select 'duplicate'::text, null::jsonb, null::uuid;
    return;
  end if;

  if v_conversation.state in ('answered', 'ignored') then
    return query select v_conversation.state, null::jsonb, null::uuid;
    return;
  end if;

  if v_conversation.state = 'approved' then
    select t.* into v_ticket from public.tickets t where t.id = v_conversation.ticket_id;
    if not found then
      return query select 'not_found'::text, null::jsonb, null::uuid;
      return;
    end if;
    if p_relay_provider_message_id is not null then
      insert into public.relay_replies
        (provider_message_id, body, received_at, outcome, ticket_id, held_conversation_id)
      values
        (p_relay_provider_message_id, p_reply_text, p_received_at, 'approved', v_ticket.id,
          p_held_conversation_id)
      on conflict (provider_message_id) do nothing
      returning id into v_claim_id;
      if v_claim_id is null then
        return query select 'duplicate'::text, null::jsonb, null::uuid;
        return;
      end if;
    end if;
    return query
    select 'already_approved'::text,
      to_jsonb(v_ticket) || jsonb_build_object('organizations', jsonb_build_object('name', o.name)),
      null::uuid
    from public.organizations o
    where o.id = v_organization_id;
    return;
  end if;

  -- The claim, last of the checks: nothing is written unless it is new.
  if p_relay_provider_message_id is not null then
    insert into public.relay_replies
      (provider_message_id, body, received_at, outcome, held_conversation_id)
    values
      (p_relay_provider_message_id, p_reply_text, p_received_at, 'approved', p_held_conversation_id)
    on conflict (provider_message_id) do nothing
    returning id into v_claim_id;
    if v_claim_id is null then
      return query select 'duplicate'::text, null::jsonb, null::uuid;
      return;
    end if;
  end if;

  for v_held in
    select h.id, h.inbound_text_id, h.body, h.received_at
    from public.held_texts h
    where h.held_conversation_id = p_held_conversation_id
    order by h.received_at, h.created_at, h.id
    for update
  loop
    if v_ticket.id is null then
      insert into public.tickets
        (organization_id, created_by, type, channel, status, priority, category,
          title, description, last_activity_at)
      values
        (v_organization_id, null, 'request', 'text', 'open', 'normal', null,
          coalesce(nullif(p_titles ->> v_held.id::text, ''), 'Text message'),
          v_held.body, p_at)
      returning * into v_ticket;
      v_message_id := null;
    else
      insert into public.ticket_messages
        (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
      values
        (v_ticket.id, v_organization_id, null, 'public', 'text', v_held.body, false, v_held.received_at)
      returning id into v_message_id;
    end if;

    -- Kyle's replies on the Ticket text the number that last texted.
    update public.inbound_texts i
    set ticket_id = v_ticket.id,
        message_id = v_message_id,
        opens_ticket = v_message_id is null
    where i.id = v_held.inbound_text_id;
  end loop;

  if v_ticket.id is null then
    raise exception 'a held conversation without held texts' using errcode = 'P0002';
  end if;

  if p_reply_body is not null then
    insert into public.ticket_messages
      (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values
      (v_ticket.id, v_organization_id, p_author_id, 'public', 'text', p_reply_body, false, p_at)
    returning id into v_reply_message_id;
  end if;

  update public.held_conversations h
  set state = 'approved',
      approved_at = p_at,
      ticket_id = v_ticket.id,
      settled_by = p_settled_by
  where h.id = p_held_conversation_id;

  if v_claim_id is not null then
    update public.relay_replies r
    set ticket_id = v_ticket.id,
        message_id = v_reply_message_id
    where r.id = v_claim_id;
  end if;

  -- An admin approval owes Kyle no numbered alert: it starts out alerted.
  insert into public.ticket_follow_ups (ticket_id, kind, reply_message_id, kyle_alerted_at)
  values (
    v_ticket.id, 'approval', v_reply_message_id,
    case when p_relay_provider_message_id is null then p_at end
  );

  return query
  select 'approved'::text,
    to_jsonb(v_ticket) || jsonb_build_object('organizations', jsonb_build_object('name', o.name)),
    v_reply_message_id
  from public.organizations o
  where o.id = v_organization_id;
end;
$$;

create or replace function public.desk_ignore_held_conversation(
  p_held_conversation_id uuid,
  p_relay_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_settled_by uuid,
  p_at timestamptz
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_organization_id uuid;
  v_conversation public.held_conversations%rowtype;
  v_result text;
  v_claim_id uuid;
begin
  -- Fenced on the reply's MessageSid, before any other lock.
  if p_relay_provider_message_id is not null
    and public.desk_fence_relay_reply(p_relay_provider_message_id) then
    return 'duplicate';
  end if;

  if p_relay_provider_message_id is not null and p_reply_text is null then
    raise exception 'a Relay ignore needs its reply text' using errcode = '22004';
  end if;

  -- organization_id never changes, so reading it unlocked is safe.
  select h.organization_id into v_organization_id
  from public.held_conversations h
  where h.id = p_held_conversation_id;
  if found then
    perform pg_advisory_xact_lock(hashtextextended('text_intake:' || v_organization_id::text, 0));
    select h.* into v_conversation
    from public.held_conversations h
    where h.id = p_held_conversation_id
    for update;
  end if;

  -- The MessageSid first: a replay must not change anything.
  if p_relay_provider_message_id is not null and exists (
    select 1 from public.relay_replies r where r.provider_message_id = p_relay_provider_message_id
  ) then
    return 'duplicate';
  end if;

  v_result := case
    when v_conversation.id is null then 'not_found'
    when v_conversation.state in ('approved', 'answered') then v_conversation.state
    else 'ignored'
  end;

  if p_relay_provider_message_id is not null then
    -- The row and its outcome; a concurrent duplicate loses here, before
    -- anything changes.
    insert into public.relay_replies
      (provider_message_id, body, received_at, outcome, reason, ticket_id, held_conversation_id)
    values (
      p_relay_provider_message_id,
      p_reply_text,
      coalesce(p_received_at, p_at),
      case when v_result = 'ignored' then 'ignored' else 'rejected' end,
      case v_result
        when 'not_found' then 'unknown_held'
        when 'approved' then 'held_settled'
        when 'answered' then 'held_settled'
      end,
      v_conversation.ticket_id,
      v_conversation.id
    )
    on conflict (provider_message_id) do nothing
    returning id into v_claim_id;
    if v_claim_id is null then
      return 'duplicate';
    end if;
  end if;

  if v_conversation.state = 'held' then
    update public.held_conversations h
    set state = 'ignored',
        ignored_at = p_at,
        settled_by = p_settled_by
    where h.id = p_held_conversation_id;
  end if;

  return v_result;
end;
$$;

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
  -- Fenced on the reply's MessageSid, before any other lock.
  if public.desk_fence_relay_reply(p_provider_message_id) then
    return 'duplicate';
  end if;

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

revoke execute on function public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)
  to service_role;
revoke execute on function public.desk_split_text(
  text, text, timestamptz, uuid, uuid, text, uuid, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.desk_split_text(
  text, text, timestamptz, uuid, uuid, text, uuid, text, timestamptz
) to service_role;
revoke execute on function public.desk_approve_held_conversation(
  uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.desk_approve_held_conversation(
  uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz
) to service_role;
revoke execute on function public.desk_ignore_held_conversation(uuid, text, text, timestamptz, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_ignore_held_conversation(uuid, text, text, timestamptz, uuid, timestamptz)
  to service_role;
revoke execute on function public.desk_ignore_unmatched_text_by_relay(text, text, timestamptz, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_ignore_unmatched_text_by_relay(text, text, timestamptz, uuid, timestamptz)
  to service_role;
