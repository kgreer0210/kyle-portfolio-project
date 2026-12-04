-- Held-text answer fixes (spec #176, ADR-0003), after a review of #179–#181.
--
-- 1. outbound_client_texts.latest_held_text_id: the newest held text when
--    an answer was authorized, so recording it can tell whether the client
--    texted again meanwhile.
-- 2. desk_authorize_held_answer also returns when the send was authorized
--    and confirmed (a duplicate delivery of the same reply can tell a
--    live attempt from a dead one), refuses a reply whose send names
--    another conversation, and records the newest held text.
-- 3. desk_confirm_client_text tells a row another attempt already
--    confirmed or settled ('already_started') from the wrong client, and
--    revokes an answer whose conversation was approved or ignored since
--    it was authorized ('revoked').
-- 4. desk_answer_held_conversation returns the conversation's state, or
--    'duplicate'. It takes the client's intake lock, and leaves the
--    conversation held when a client text arrived after the answer was
--    authorized, so Kyle can still approve it.

alter table public.outbound_client_texts
  add column if not exists latest_held_text_id uuid
    references public.held_texts (id) on delete set null;

-- As 20261204150000, except as listed above. The return type changed, so
-- the function is dropped first.
drop function if exists public.desk_authorize_held_answer(uuid, uuid, text, timestamptz);
create function public.desk_authorize_held_answer(
  p_held_conversation_id uuid,
  p_organization_id uuid,
  p_provider_message_id text,
  p_at timestamptz
)
returns table (
  out_status text,
  out_to_number text,
  out_outbound_id uuid,
  out_outcome text,
  out_authorized_at timestamptz,
  out_sending_at timestamptz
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
  select o.* into v_earlier
  from public.outbound_client_texts o
  where o.relay_provider_message_id = p_provider_message_id;
  if found then
    -- This reply's send is about one conversation only.
    if v_earlier.held_conversation_id is distinct from p_held_conversation_id then
      return query select 'wrong_client'::text, null::text, null::uuid, null::text,
        null::timestamptz, null::timestamptz;
      return;
    end if;
    return query select 'resumed'::text, null::text, v_earlier.id, v_earlier.outcome,
      v_earlier.authorized_at, v_earlier.sending_at;
    return;
  end if;

  select h.* into v_conversation
  from public.held_conversations h
  where h.id = p_held_conversation_id;
  if not found or v_conversation.organization_id <> p_organization_id then
    return query select 'wrong_client'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz;
    return;
  end if;
  if v_conversation.state not in ('held', 'answered') then
    return query select 'settled'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz;
    return;
  end if;

  select t.id, t.from_number into v_latest_text, v_number
  from public.held_texts t
  where t.held_conversation_id = p_held_conversation_id
  order by t.received_at desc, t.created_at desc
  limit 1;
  if not found then
    return query select 'no_number'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_number, 0));

  select c.organization_id, c.texting_enabled into v_owner, v_texting
  from public.contact_phone_numbers c
  where c.phone_e164 = v_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'not_client_number'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz;
    return;
  end if;
  if not v_texting then
    return query select 'texting_off'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz;
    return;
  end if;
  if public.sms_is_opted_out(v_number) then
    return query select 'opted_out'::text, null::text, null::uuid, null::text,
      null::timestamptz, null::timestamptz;
    return;
  end if;

  insert into public.outbound_client_texts
    (held_conversation_id, relay_provider_message_id, organization_id, to_number, kind, authorized_at,
     latest_held_text_id)
  values (p_held_conversation_id, p_provider_message_id, p_organization_id, v_number, 'answer', p_at,
          v_latest_text)
  on conflict (relay_provider_message_id) do nothing
  returning id into v_id;
  if v_id is null then
    -- A concurrent attempt of the same reply authorized it first.
    select o.* into v_earlier
    from public.outbound_client_texts o
    where o.relay_provider_message_id = p_provider_message_id;
    if v_earlier.held_conversation_id is distinct from p_held_conversation_id then
      return query select 'wrong_client'::text, null::text, null::uuid, null::text,
        null::timestamptz, null::timestamptz;
      return;
    end if;
    return query select 'resumed'::text, null::text, v_earlier.id, v_earlier.outcome,
      v_earlier.authorized_at, v_earlier.sending_at;
    return;
  end if;

  return query select 'authorized'::text, v_number, v_id, 'authorized'::text, p_at, null::timestamptz;
end;
$$;

revoke execute on function public.desk_authorize_held_answer(uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_authorize_held_answer(uuid, uuid, text, timestamptz)
  to service_role;

-- As 20261204150000, except: a row no longer 'authorized' (another attempt
-- confirmed or settled it) is 'already_started' and left as it is; an
-- answer whose conversation is no longer held or answered is 'revoked'.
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
    return query select 'already_started'::text, null::text;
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
  elsif v_row.kind = 'answer' and not exists (
    select 1 from public.held_conversations h
    where h.id = v_row.held_conversation_id and h.state in ('held', 'answered')
  ) then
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

-- As 20261204150000, except: it returns the conversation's state after the
-- write ('held', 'answered', or 'approved'/'ignored' when an earlier
-- attempt's send is recorded after the conversation was settled), or
-- 'duplicate', writing nothing, when the reply is already logged. It takes
-- the client's intake lock (as desk_hold_client_text does) before the
-- conversation's row, and a held text newer than the one recorded at
-- authorization keeps the conversation held: the client wrote again, so
-- Kyle still decides.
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
  v_claim_id uuid;
  v_seen public.held_texts%rowtype;
  v_newer boolean := false;
begin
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

  select t.* into v_seen
  from public.outbound_client_texts o
  join public.held_texts t on t.id = o.latest_held_text_id
  where o.id = p_outbound_id;
  if found then
    v_newer := exists (
      select 1 from public.held_texts t
      where t.held_conversation_id = p_held_conversation_id
        and t.id <> v_seen.id
        and (t.received_at, t.created_at) >= (v_seen.received_at, v_seen.created_at)
    );
  end if;

  if v_conversation.state in ('held', 'answered') and not v_newer then
    update public.held_conversations h
    set state = 'answered',
        answered_at = coalesce(h.answered_at, p_at)
    where h.id = p_held_conversation_id;
    return 'answered';
  end if;

  return v_conversation.state;
end;
$$;

revoke execute on function public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz
) from public, anon, authenticated;
grant execute on function public.desk_answer_held_conversation(
  text, text, timestamptz, uuid, text, uuid, timestamptz
) to service_role;
