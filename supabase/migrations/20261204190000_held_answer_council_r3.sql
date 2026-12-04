-- Held-text answer fixes, council round 3 (spec #176, ADR-0003).
--
-- 1. A released answer send is never deleted: desk_release_held_answer
--    marks it 'released' (a new outcome), keeping its conversation and the
--    reply's MessageSid, so the reply's retry resumes on that conversation
--    (never re-routed by a newer alert) and the daily backstop still finds
--    it. desk_authorize_held_answer re-checks the state, number and
--    opt-out, then authorizes a released send of the same conversation
--    again in place (a fresh authorized_at), or revokes it when it can't be
--    sent now. The service role can no longer delete client texts.
-- 2. Any answer send fences its reply's MessageSid, whatever its outcome.
--    Once one was revoked or not sent, the reply may still be posted on the
--    Ticket its own conversation was approved into
--    (desk_post_relay_reply), or rejected about its own conversation
--    (desk_record_relay_reply). Nothing else.
-- 3. desk_record_relay_reply takes p_outbound_id: an answer send Twilio
--    refused is marked 'not_sent' in the rejection's own transaction,
--    before the fence check.
-- 4. The backstop settles every unlogged answer send past the
--    reservation: 'sent' is recorded as answered ('answered': no notice);
--    'revoked', 'not_sent' and 'released' (revoked now) are logged rejected
--    ('not_sent': the not-sent notice). Nothing is ever sent.
-- 5. desk_answer_held_conversation takes p_author_lookup_failed: on an
--    approved conversation it raises, writing nothing, so the retry posts
--    the answer on the Ticket.
-- 6. desk_approve_held_conversation reads held texts by insertion order
--    (held_texts.seq), never received_at.
-- 7. The re-reads under a row lock in desk_confirm_client_text and
--    desk_settle_stale_held_answer guard a row that is gone.

alter table public.outbound_client_texts drop constraint if exists outbound_client_texts_outcome_check;
alter table public.outbound_client_texts
  add constraint outbound_client_texts_outcome_check
  check (outcome in ('authorized', 'sending', 'revoked', 'sent', 'not_sent', 'released'));

-- Releasing no longer deletes (20261204180000 granted it for that).
revoke delete on table public.outbound_client_texts from service_role;

-- Take the reply's lock; true when another path already claimed the reply:
-- it is logged, or it has an answer send, whatever its outcome. (A revoked
-- or not-sent one is let through only by desk_post_relay_reply and
-- desk_record_relay_reply, where its own state says the reply goes.)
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
  );
end;
$$;

revoke execute on function public.desk_fence_relay_reply(text) from public, anon, authenticated;
grant execute on function public.desk_fence_relay_reply(text) to service_role;

-- A rejected Relay reply's log row, fenced: false, writing no row, when the
-- reply is already logged, or it has an answer send that is live or went
-- out, or one settled without reaching the client (revoked, not sent) about
-- another conversation. With p_outbound_id, that answer send (Twilio
-- refused it) is first marked 'not_sent', if it is still 'sending'.
drop function if exists public.desk_record_relay_reply(
  text, text, timestamptz, text, text, uuid, uuid, uuid, uuid
);
create function public.desk_record_relay_reply(
  p_provider_message_id text,
  p_body text,
  p_received_at timestamptz,
  p_outcome text,
  p_reason text,
  p_ticket_id uuid,
  p_message_id uuid,
  p_unmatched_text_id uuid,
  p_held_conversation_id uuid,
  p_outbound_id uuid default null
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_send public.outbound_client_texts%rowtype;
  v_id uuid;
begin
  perform public.desk_lock_relay_reply(p_provider_message_id);

  if p_outbound_id is not null then
    update public.outbound_client_texts o
    set outcome = 'not_sent',
        provider_message_id = null
    where o.id = p_outbound_id
      and o.kind = 'answer'
      and o.relay_provider_message_id = p_provider_message_id
      and o.outcome = 'sending';
  end if;

  if exists (
    select 1 from public.relay_replies r where r.provider_message_id = p_provider_message_id
  ) then
    return false;
  end if;

  select o.* into v_send
  from public.outbound_client_texts o
  where o.relay_provider_message_id = p_provider_message_id
    and o.kind = 'answer';
  if found and not (
    v_send.outcome in ('revoked', 'not_sent')
    and p_held_conversation_id is not null
    and v_send.held_conversation_id = p_held_conversation_id
  ) then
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
  text, text, timestamptz, text, text, uuid, uuid, uuid, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.desk_record_relay_reply(
  text, text, timestamptz, text, text, uuid, uuid, uuid, uuid, uuid
) to service_role;

-- As 20261204180000, except the fence: refused while the reply is logged
-- or has an answer send, unless that send was revoked or not sent and its
-- own conversation was approved into this Ticket.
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
  v_send public.outbound_client_texts%rowtype;
begin
  -- Fenced on the reply's MessageSid, before any other lock.
  perform public.desk_lock_relay_reply(p_provider_message_id);
  if exists (
    select 1 from public.relay_replies r where r.provider_message_id = p_provider_message_id
  ) then
    return null;
  end if;
  select o.* into v_send
  from public.outbound_client_texts o
  where o.relay_provider_message_id = p_provider_message_id
    and o.kind = 'answer';
  -- An approval is final, so reading the conversation unlocked is safe.
  if found and not (
    v_send.outcome in ('revoked', 'not_sent')
    and exists (
      select 1 from public.held_conversations h
      where h.id = v_send.held_conversation_id
        and h.state = 'approved'
        and h.ticket_id = p_ticket_id
    )
  ) then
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

revoke execute on function public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)
  to service_role;

-- As 20261204180000, except a 'released' send of this same conversation:
-- the state, number and opt-out are checked again, then it is authorized
-- again in place (fresh authorized_at, the newest held text's number), or
-- revoked when it can't be sent now (the refusal is returned).
create or replace function public.desk_authorize_held_answer(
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
  v_status text;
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
    if v_earlier.outcome <> 'released' then
      return query select 'resumed'::text, null::text, v_earlier.id, v_earlier.outcome,
        v_earlier.authorized_at, v_earlier.sending_at, null::uuid;
      return;
    end if;
    -- Released: checked again below, like a new send.
  end if;

  select h.* into v_conversation
  from public.held_conversations h
  where h.id = p_held_conversation_id;
  if not found or v_conversation.organization_id <> p_organization_id then
    v_status := 'wrong_client';
  elsif v_conversation.state not in ('held', 'answered') then
    v_status := 'settled';
  else
    -- The last one inserted, never the latest by the app's clock.
    select t.id, t.from_number into v_latest_text, v_number
    from public.held_texts t
    where t.held_conversation_id = p_held_conversation_id
    order by t.seq desc
    limit 1;
    if not found then
      v_status := 'no_number';
    else
      perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_number, 0));

      select c.organization_id, c.texting_enabled into v_owner, v_texting
      from public.contact_phone_numbers c
      where c.phone_e164 = v_number
      for update;
      if not found or v_owner <> p_organization_id then
        v_status := 'not_client_number';
      elsif not v_texting then
        v_status := 'texting_off';
      elsif public.sms_is_opted_out(v_number) then
        v_status := 'opted_out';
      end if;
    end if;
  end if;

  if v_status is not null then
    if v_earlier.id is not null then
      -- A released send that can't go now: revoked, so the reply goes where
      -- its state says (desk_post_relay_reply, desk_record_relay_reply).
      update public.outbound_client_texts o
      set outcome = 'revoked',
          sending_at = null
      where o.id = v_earlier.id and o.outcome = 'released';
    end if;
    return query select v_status, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz, null::uuid;
    return;
  end if;

  if v_earlier.id is not null then
    update public.outbound_client_texts o
    set outcome = 'authorized',
        authorized_at = p_at,
        sending_at = null,
        to_number = v_number,
        latest_held_text_id = v_latest_text,
        relay_reply_text = p_reply_text,
        answer_body = p_body
    where o.id = v_earlier.id
    returning o.id into v_id;
  else
    insert into public.outbound_client_texts
      (held_conversation_id, relay_provider_message_id, organization_id, to_number, kind, authorized_at,
       latest_held_text_id, relay_reply_text, answer_body)
    values (p_held_conversation_id, p_provider_message_id, p_organization_id, v_number, 'answer', p_at,
            v_latest_text, p_reply_text, p_body)
    returning id into v_id;
  end if;

  return query select 'authorized'::text, v_number, v_id, 'authorized'::text, p_at,
    null::timestamptz, null::uuid;
end;
$$;

revoke execute on function public.desk_authorize_held_answer(uuid, uuid, text, timestamptz, text, text)
  from public, anon, authenticated;
grant execute on function public.desk_authorize_held_answer(uuid, uuid, text, timestamptz, text, text)
  to service_role;

-- Give back an answer send its attempt never confirmed (it failed before
-- the gateway call): marked 'released' only while still 'authorized',
-- under the reply's lock. Never deleted: it keeps its conversation and the
-- reply's MessageSid, so the reply's next delivery resumes there. True
-- when it was released.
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
  update public.outbound_client_texts o
  set outcome = 'released'
  where o.id = p_outbound_id and o.outcome = 'authorized'
  returning o.id into v_id;
  return v_id is not null;
end;
$$;

revoke execute on function public.desk_release_held_answer(uuid) from public, anon, authenticated;
grant execute on function public.desk_release_held_answer(uuid) to service_role;

-- As 20261204180000, except the re-read under the row lock finding no row
-- says 'already_started'.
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
  if not found or v_row.outcome <> 'authorized' then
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

-- As 20261204180000, except p_author_lookup_failed: when the conversation
-- is approved and the admin author couldn't be read (not merely missing),
-- it raises, writing nothing, so the retry posts the answer on the Ticket.
-- The new parameter has a default, so the eight-argument form is dropped
-- (not overloaded).
drop function if exists public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz, uuid
);
create function public.desk_answer_held_conversation(
  p_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_held_conversation_id uuid,
  p_body text,
  p_outbound_id uuid,
  p_at timestamptz,
  p_author_id uuid default null,
  p_author_lookup_failed boolean default false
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

  if v_conversation.state = 'approved' and v_conversation.ticket_id is not null
    and p_author_id is null and p_author_lookup_failed then
    -- Rolls back the claim too: the retry records it with the Ticket message.
    raise exception 'admin author unknown' using errcode = 'P0001';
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
  text, text, timestamptz, uuid, text, uuid, timestamptz, uuid, boolean
) from public, anon, authenticated;
grant execute on function public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz, uuid, boolean
) to service_role;

-- The daily backstop's list: answer sends, whatever their outcome, since
-- before p_before (past the send reservation) whose reply was never logged.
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
    and coalesce(o.sending_at, o.authorized_at) < p_before
    and not exists (
      select 1 from public.relay_replies r where r.provider_message_id = o.relay_provider_message_id
    )
  order by o.authorized_at, o.id;
$$;

revoke execute on function public.desk_list_stale_held_answers(timestamptz) from public, anon, authenticated;
grant execute on function public.desk_list_stale_held_answers(timestamptz) to service_role;

-- Settle one stale answer send, under the reply's lock, if it is still
-- stale and unlogged ('skipped' otherwise). Never sent ('authorized' or
-- 'released', revoked now; 'revoked'; 'not_sent'): the reply logged
-- rejected ('held_not_sendable'): 'not_sent'. Cut off mid-send ('sending'):
-- recorded as an answer (desk_answer_held_conversation: answered unless
-- the client texted again; on the Ticket if approved): 'uncertain'. Sent,
-- with only its log row lost: recorded the same way: 'answered'. out_state
-- is the conversation's state after it. Nothing is ever sent.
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
  if not found
    or coalesce(v_row.sending_at, v_row.authorized_at) >= p_before
    or exists (select 1 from public.relay_replies r where r.provider_message_id = v_sid)
  then
    return query select 'skipped'::text, null::uuid, null::text;
    return;
  end if;

  if v_row.outcome in ('sending', 'sent') then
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
    return query select case when v_row.outcome = 'sent' then 'answered' else 'uncertain' end,
      v_row.held_conversation_id, v_state;
    return;
  end if;

  if v_row.outcome in ('authorized', 'released') then
    update public.outbound_client_texts o
    set outcome = 'revoked',
        sending_at = null
    where o.id = p_outbound_id;
  end if;
  insert into public.relay_replies
    (provider_message_id, body, received_at, outcome, reason, held_conversation_id)
  values
    (v_sid, coalesce(v_row.relay_reply_text, v_row.answer_body, ''), v_row.authorized_at, 'rejected',
      'held_not_sendable', v_row.held_conversation_id);
  select h.state into v_state from public.held_conversations h where h.id = v_row.held_conversation_id;
  return query select 'not_sent'::text, v_row.held_conversation_id, v_state;
end;
$$;

revoke execute on function public.desk_settle_stale_held_answer(uuid, timestamptz, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_settle_stale_held_answer(uuid, timestamptz, uuid, timestamptz)
  to service_role;

-- As 20261204180000, except held texts are read by insertion order
-- (held_texts.seq), never by the app's received_at clock.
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
  -- Fenced on the reply's MessageSid (any answer send claims it), before
  -- any other lock.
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
    -- Insertion order: the app's received_at clock can run backwards.
    order by h.seq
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

revoke execute on function public.desk_approve_held_conversation(
  uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.desk_approve_held_conversation(
  uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz
) to service_role;
