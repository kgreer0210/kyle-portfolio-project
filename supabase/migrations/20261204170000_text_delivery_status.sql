-- Outbound text delivery status and Try again (#189, spec #184). Add-only:
-- one column, one widened check, and new or replaced functions; nothing is
-- dropped.
--
-- 1. text_conversation_messages.retry_of_id: a Try again is a new outbound
--    row pointing at the failed one. Unique, so a failed text is retried
--    once (a double-submit gets the existing retry).
-- 2. delivery_status also allows 'email_fallback': a Text Ticket reply that
--    couldn't go by text and was emailed instead (no MessageSid, so status
--    callbacks never touch it).
-- 3. desk_record_text_delivery: a Twilio status callback, applied forward
--    only by MessageSid.
-- 4. desk_record_ticket_reply_text: a Ticket reply's text result, plus the
--    outbound conversation text with its MessageSid, in one transaction.
-- 5. desk_record_ticket_reply_email_fallback: the conversation row for a
--    Ticket reply that went by email instead.
-- 6. desk_start_text_retry: claim a Try again.
-- 7. desk_finish_conversation_reply (replaced): a retried Ticket reply
--    doesn't mark the client's Pending texts answered.
--
-- Like every desk function: security invoker, service role only.

alter table public.text_conversation_messages
  add column if not exists retry_of_id uuid
    references public.text_conversation_messages (id) on delete set null;
alter table public.text_conversation_messages
  drop constraint if exists text_conversation_messages_retry_of_id_key;
alter table public.text_conversation_messages
  add constraint text_conversation_messages_retry_of_id_key unique (retry_of_id);

alter table public.text_conversation_messages
  drop constraint if exists text_conversation_messages_delivery_status_check;
alter table public.text_conversation_messages
  add constraint text_conversation_messages_delivery_status_check check (
    delivery_status in (
      'queued', 'accepted', 'sending', 'sent', 'delivered', 'failed', 'undelivered', 'email_fallback'
    )
  );

-- Forward-only order: queued/accepted/sending < sent < failed/undelivered
-- < delivered. Matches textDeliveryAdvances in src/lib/ticketDesk/rules.ts.
create or replace function public.desk_text_delivery_rank(p_status text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case p_status
    when 'queued' then 0
    when 'accepted' then 0
    when 'sending' then 0
    when 'sent' then 1
    when 'failed' then 2
    when 'undelivered' then 2
    when 'delivered' then 3
  end
$$;

-- Apply a status callback to the outbound text with that MessageSid, under
-- its row lock:
--   'unknown' no outbound text has that SID (nothing written);
--   'stale'   the status isn't ahead of the saved one: a late, repeated or
--             out-of-order callback never moves a text back;
--   'applied' saved with its time and, for failures, Twilio's error code.
create or replace function public.desk_record_text_delivery(
  p_provider_message_id text,
  p_status text,
  p_error_code text,
  p_at timestamptz
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.text_conversation_messages%rowtype;
begin
  if public.desk_text_delivery_rank(p_status) is null then
    raise exception 'unknown delivery status' using errcode = '22023';
  end if;

  select m.* into v_row
  from public.text_conversation_messages m
  where m.provider_message_id = p_provider_message_id
    and m.direction = 'out'
  for update;
  if not found then
    return 'unknown';
  end if;

  if v_row.delivery_status is not null
    and v_row.delivery_status <> 'email_fallback'
    and public.desk_text_delivery_rank(p_status) <= public.desk_text_delivery_rank(v_row.delivery_status)
  then
    return 'stale';
  end if;

  update public.text_conversation_messages m
  set delivery_status = p_status,
      delivery_status_at = p_at,
      delivery_error_code = case when p_status in ('failed', 'undelivered') then p_error_code end
  where m.id = v_row.id;
  return 'applied';
end;
$$;

-- The client's conversation ID (one per organization), made on first use.
create or replace function public.desk_conversation_for(p_organization_id uuid, p_at timestamptz)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.text_conversations as tc (organization_id, last_message_at)
  values (p_organization_id, p_at)
  on conflict (organization_id) do update
    set last_message_at = greatest(tc.last_message_at, excluded.last_message_at)
  returning tc.id into v_id;
  return v_id;
end;
$$;

-- A Ticket reply's text result, in one transaction: the authorization's
-- outcome (as the desk's recordClientTextResult writes it) and, when Twilio
-- took it, the outbound conversation text with its MessageSid, status
-- 'queued', the Ticket and the Ticket message. Repeating it writes nothing
-- new (the Ticket message is linked once).
create or replace function public.desk_record_ticket_reply_text(
  p_outbound_id uuid,
  p_provider_message_id text,
  p_ticket_id uuid,
  p_ticket_message_id uuid,
  p_organization_id uuid,
  p_body text,
  p_author_id uuid,
  p_at timestamptz
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_outbound public.outbound_client_texts%rowtype;
  v_conversation_id uuid;
  v_business_number text;
begin
  update public.outbound_client_texts o
  set outcome = case when p_provider_message_id is null then 'not_sent' else 'sent' end,
      provider_message_id = p_provider_message_id
  where o.id = p_outbound_id
  returning o.* into v_outbound;
  if not found or p_provider_message_id is null then
    return;
  end if;
  if v_outbound.ticket_id <> p_ticket_id or v_outbound.organization_id <> p_organization_id then
    raise exception 'outbound text belongs to another ticket' using errcode = '22023';
  end if;

  v_conversation_id := public.desk_conversation_for(p_organization_id, p_at);
  select m.to_number into v_business_number
  from public.text_conversation_messages m
  where m.conversation_id = v_conversation_id and m.direction = 'in'
  order by m.created_at desc, m.id desc
  limit 1;

  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number, provider_message_id,
      delivery_status, delivery_status_at, ticket_id, ticket_message_id, author_id, created_at)
  values
    (v_conversation_id, p_organization_id, 'out', p_body, v_business_number, v_outbound.to_number,
      p_provider_message_id, 'queued', p_at, p_ticket_id, p_ticket_message_id, p_author_id, p_at)
  on conflict do nothing;
end;
$$;

-- A Text Ticket reply that was emailed instead: an outbound conversation
-- row with status 'email_fallback' and no MessageSid. Once per Ticket
-- message.
create or replace function public.desk_record_ticket_reply_email_fallback(
  p_ticket_id uuid,
  p_ticket_message_id uuid,
  p_organization_id uuid,
  p_body text,
  p_author_id uuid,
  p_at timestamptz
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_conversation_id uuid;
begin
  if not exists (
    select 1 from public.ticket_messages tm
    where tm.id = p_ticket_message_id and tm.ticket_id = p_ticket_id and tm.organization_id = p_organization_id
  ) then
    raise exception 'ticket message belongs to another ticket' using errcode = '22023';
  end if;

  v_conversation_id := public.desk_conversation_for(p_organization_id, p_at);
  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, delivery_status, delivery_status_at,
      ticket_id, ticket_message_id, author_id, created_at)
  values
    (v_conversation_id, p_organization_id, 'out', p_body, 'email_fallback', p_at,
      p_ticket_id, p_ticket_message_id, p_author_id, p_at)
  on conflict (ticket_message_id) do nothing;
end;
$$;

-- Claim a Try again of a failed or undelivered outbound text, under the
-- client's intake lock (like a quick reply) and the failed row's lock:
--   'not_found'  no such outbound text for this client;
--   'not_failed' it isn't failed or undelivered;
--   'duplicate'  it was retried already: that retry's row comes back;
--   'no_number' / 'texting_off' / 'opted_out': its number can't be texted;
--   'claimed'    a new outbound row (same body, number and Ticket, no
--                Ticket message) with retry_of_id set and no MessageSid;
--                desk_finish_conversation_reply records what became of it.
create or replace function public.desk_start_text_retry(
  p_organization_id uuid,
  p_conversation_message_id uuid,
  p_author_id uuid,
  p_at timestamptz
)
returns table (
  out_status text,
  out_conversation_message_id uuid,
  out_to_number text,
  out_body text
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_failed public.text_conversation_messages%rowtype;
  v_retry_id uuid;
  v_contact public.contact_phone_numbers%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  select m.* into v_failed
  from public.text_conversation_messages m
  where m.id = p_conversation_message_id
    and m.organization_id = p_organization_id
    and m.direction = 'out'
  for update;
  if not found then
    return query select 'not_found'::text, null::uuid, null::text, null::text;
    return;
  end if;
  if v_failed.delivery_status is null or v_failed.delivery_status not in ('failed', 'undelivered') then
    return query select 'not_failed'::text, null::uuid, null::text, null::text;
    return;
  end if;

  select m.id into v_retry_id
  from public.text_conversation_messages m
  where m.retry_of_id = v_failed.id;
  if found then
    return query select 'duplicate'::text, v_retry_id, null::text, null::text;
    return;
  end if;

  -- Read, not locked: see desk_start_conversation_reply (lock order). The
  -- desk's gateway wrapper re-checks opt-out and texting-off before the send.
  select c.* into v_contact
  from public.contact_phone_numbers c
  where c.phone_e164 = v_failed.to_number
    and c.organization_id = p_organization_id;
  if not found then
    return query select 'no_number'::text, null::uuid, null::text, null::text;
    return;
  end if;
  if not v_contact.texting_enabled then
    return query select 'texting_off'::text, null::uuid, v_failed.to_number, null::text;
    return;
  end if;
  if public.sms_is_opted_out(v_failed.to_number) then
    return query select 'opted_out'::text, null::uuid, v_failed.to_number, null::text;
    return;
  end if;

  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number, ticket_id,
      author_id, retry_of_id, created_at)
  values
    (v_failed.conversation_id, p_organization_id, 'out', v_failed.body, v_failed.from_number,
      v_failed.to_number, v_failed.ticket_id, p_author_id, v_failed.id, p_at)
  returning id into v_retry_id;

  update public.text_conversations tc
  set last_message_at = greatest(tc.last_message_at, p_at)
  where tc.id = v_failed.conversation_id;

  return query select 'claimed'::text, v_retry_id, v_failed.to_number, v_failed.body;
end;
$$;

-- Replaced (#187's version): unchanged, except that a text on a Ticket (a
-- retried Ticket reply) doesn't mark the client's Pending texts answered.
create or replace function public.desk_finish_conversation_reply(
  p_conversation_message_id uuid,
  p_outcome text,
  p_provider_message_id text,
  p_at timestamptz
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_reply public.text_conversation_messages%rowtype;
begin
  if p_outcome not in ('sent', 'uncertain', 'not_sent') then
    raise exception 'unknown reply outcome' using errcode = '22023';
  end if;

  select m.* into v_reply
  from public.text_conversation_messages m
  where m.id = p_conversation_message_id
    and m.direction = 'out'
  for update;
  if not found then
    return;
  end if;

  if p_outcome = 'not_sent' then
    -- Only a claim that never got a MessageSid can be taken back.
    delete from public.text_conversation_messages m
    where m.id = v_reply.id and m.provider_message_id is null;
    return;
  end if;

  if p_provider_message_id is not null then
    update public.text_conversation_messages m
    set provider_message_id = p_provider_message_id,
        delivery_status = coalesce(m.delivery_status, 'queued'),
        delivery_status_at = coalesce(m.delivery_status_at, p_at)
    where m.id = v_reply.id;
  end if;

  if v_reply.ticket_id is not null then
    return;
  end if;

  update public.text_conversation_messages m
  set pending_state = 'answered'
  where m.organization_id = v_reply.organization_id
    and m.pending_state = 'pending'
    and m.created_at <= v_reply.created_at;
end;
$$;

revoke execute on function public.desk_text_delivery_rank(text) from public, anon, authenticated;
grant execute on function public.desk_text_delivery_rank(text) to service_role;
revoke execute on function public.desk_record_text_delivery(text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_record_text_delivery(text, text, text, timestamptz)
  to service_role;
revoke execute on function public.desk_conversation_for(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.desk_conversation_for(uuid, timestamptz) to service_role;
revoke execute on function public.desk_record_ticket_reply_text(uuid, text, uuid, uuid, uuid, text, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_record_ticket_reply_text(uuid, text, uuid, uuid, uuid, text, uuid, timestamptz)
  to service_role;
revoke execute on function public.desk_record_ticket_reply_email_fallback(uuid, uuid, uuid, text, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_record_ticket_reply_email_fallback(uuid, uuid, uuid, text, uuid, timestamptz)
  to service_role;
revoke execute on function public.desk_start_text_retry(uuid, uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_start_text_retry(uuid, uuid, uuid, timestamptz)
  to service_role;
revoke execute on function public.desk_finish_conversation_reply(uuid, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_finish_conversation_reply(uuid, text, text, timestamptz)
  to service_role;
