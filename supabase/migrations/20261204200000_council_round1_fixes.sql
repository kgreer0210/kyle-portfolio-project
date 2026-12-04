-- Council round 1 fixes (spec #184). Add-only: two columns, one table, two
-- new functions, three new overloads and six replaced functions; nothing
-- dropped. The older overloads stay in the database, uncalled.
--
-- 1. A quick reply or Try again is re-checked right before the Twilio
--    call (desk_confirm_conversation_text, new): under the number's lock
--    and row lock the number must still be the client's, with texting on
--    and not opted out, and the claim becomes a short reservation
--    (text_conversation_messages.sending_at). replace_contact_phones
--    refuses (55006) to remove that number or turn its texting off while
--    the reservation is live (until the claim is finished, at most 60
--    seconds), as it already does for Ticket replies (outbound_client_texts).
-- 2. text_conversation_messages.send_finished_at: when a claim's outcome
--    was recorded. A repeated requestId (or a repeated Try again) reports
--    its first claim as 'sent' (has a MessageSid), 'in_flight' (not
--    finished, claimed under 60 seconds ago) or 'unknown' (anything else:
--    it timed out, or its request died). A requestId reused for another
--    client or another body is a 'conflict'.
-- 3. desk_start_conversation_reply (new overload) takes the number the
--    reply box showed (p_expected_to): if another number texted since,
--    nothing is claimed ('number_changed').
-- 4. desk_start_text_retry (new overload): a quick reply's retry answers
--    what the original answered (its answers_pending_ids), not everything
--    pending now.
-- 5. Outbound rows record the Business number (p_from_number) as
--    from_number: texts assigned from Unmatched have no to_number to copy.
--    New overloads of desk_start_conversation_reply, desk_start_text_retry
--    and desk_record_ticket_reply_text take it.
-- 6. text_delivery_early_statuses: a status callback for a MessageSid no
--    text has yet (Twilio can post before the desk saves the SID) is kept,
--    forward only, and applied when the SID is saved. The callback and
--    the SID's save serialize on the advisory lock 'text_delivery:' || SID.
-- 7. Twilio's 'canceled' counts as 'failed' (rank 2).
-- 8. desk_convert_pending_texts: the Ticket's created_at is the first
--    text's received time, so its opener sorts before the later texts.
--
-- Like every desk function: security invoker, service role only.

alter table public.text_conversation_messages
  add column if not exists sending_at timestamptz,
  add column if not exists send_finished_at timestamptz;

create index if not exists text_conversation_messages_sending_idx
  on public.text_conversation_messages (organization_id, to_number)
  where sending_at is not null;

create table if not exists public.text_delivery_early_statuses (
  provider_message_id text primary key,
  status text not null
    check (status in ('queued', 'accepted', 'sending', 'sent', 'delivered', 'failed', 'undelivered')),
  error_code text,
  status_at timestamptz not null,
  created_at timestamptz not null default timezone('utc', now())
);

alter table public.text_delivery_early_statuses enable row level security;
revoke all on table public.text_delivery_early_statuses from anon, authenticated;
grant select, insert, update, delete on table public.text_delivery_early_statuses to service_role;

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
    when 'canceled' then 2
    when 'delivered' then 3
  end
$$;

-- Apply a status Twilio posted before this outbound text had its SID.
-- The caller holds the advisory lock 'text_delivery:' || SID.
create or replace function public.desk_apply_early_text_delivery(p_conversation_message_id uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.text_conversation_messages%rowtype;
  v_early public.text_delivery_early_statuses%rowtype;
begin
  select m.* into v_row
  from public.text_conversation_messages m
  where m.id = p_conversation_message_id
  for update;
  if not found or v_row.provider_message_id is null then
    return;
  end if;

  delete from public.text_delivery_early_statuses e
  where e.provider_message_id = v_row.provider_message_id
  returning e.* into v_early;
  if not found then
    return;
  end if;

  if v_row.delivery_status is null
    or v_row.delivery_status = 'email_fallback'
    or public.desk_text_delivery_rank(v_early.status) > public.desk_text_delivery_rank(v_row.delivery_status)
  then
    update public.text_conversation_messages m
    set delivery_status = v_early.status,
        delivery_status_at = v_early.status_at,
        delivery_error_code = case when v_early.status in ('failed', 'undelivered') then v_early.error_code end
    where m.id = v_row.id;
  end if;
end;
$$;

revoke execute on function public.desk_apply_early_text_delivery(uuid) from public, anon, authenticated;
grant execute on function public.desk_apply_early_text_delivery(uuid) to service_role;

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
  v_status text := case when p_status = 'canceled' then 'failed' else p_status end;
  v_row public.text_conversation_messages%rowtype;
begin
  if public.desk_text_delivery_rank(v_status) is null then
    raise exception 'unknown delivery status' using errcode = '22023';
  end if;

  -- Serializes with the save of this SID (desk_finish_conversation_reply,
  -- desk_record_ticket_reply_text): a status is applied or staged, never lost.
  perform pg_advisory_xact_lock(hashtextextended('text_delivery:' || p_provider_message_id, 0));

  select m.* into v_row
  from public.text_conversation_messages m
  where m.provider_message_id = p_provider_message_id
    and m.direction = 'out'
  for update;
  if not found then
    insert into public.text_delivery_early_statuses as e (provider_message_id, status, error_code, status_at)
    values (
      p_provider_message_id, v_status,
      case when v_status in ('failed', 'undelivered') then p_error_code end, p_at)
    on conflict (provider_message_id) do update
      set status = excluded.status,
          error_code = excluded.error_code,
          status_at = excluded.status_at
      where public.desk_text_delivery_rank(excluded.status) > public.desk_text_delivery_rank(e.status);
    return 'staged';
  end if;

  if v_row.delivery_status is not null
    and v_row.delivery_status <> 'email_fallback'
    and public.desk_text_delivery_rank(v_status) <= public.desk_text_delivery_rank(v_row.delivery_status)
  then
    return 'stale';
  end if;

  update public.text_conversation_messages m
  set delivery_status = v_status,
      delivery_status_at = p_at,
      delivery_error_code = case when v_status in ('failed', 'undelivered') then p_error_code end
  where m.id = v_row.id;
  return 'applied';
end;
$$;

-- What became of an earlier claim of the same request (see header, 2).
create or replace function public.desk_claim_send_state(
  p_row public.text_conversation_messages,
  p_at timestamptz
)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when p_row.provider_message_id is not null then 'sent'
    when p_row.send_finished_at is null and p_row.created_at >= p_at - interval '60 seconds' then 'in_flight'
    else 'unknown'
  end
$$;

revoke execute on function public.desk_claim_send_state(public.text_conversation_messages, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_claim_send_state(public.text_conversation_messages, timestamptz)
  to service_role;

create or replace function public.desk_start_conversation_reply(
  p_organization_id uuid,
  p_request_id uuid,
  p_body text,
  p_author_id uuid,
  p_at timestamptz,
  p_expected_to text,
  p_from_number text
)
returns table (
  out_status text,
  out_conversation_message_id uuid,
  out_to_number text,
  out_provider_message_id text,
  out_send_state text
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_existing public.text_conversation_messages%rowtype;
  v_latest public.text_conversation_messages%rowtype;
  v_contact public.contact_phone_numbers%rowtype;
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  select m.* into v_existing
  from public.text_conversation_messages m
  where m.request_id = p_request_id;
  if found then
    if v_existing.organization_id <> p_organization_id or v_existing.body is distinct from p_body then
      return query select 'conflict'::text, null::uuid, null::text, null::text, null::text;
      return;
    end if;
    return query select 'duplicate'::text, v_existing.id, v_existing.to_number,
      v_existing.provider_message_id, public.desk_claim_send_state(v_existing, p_at);
    return;
  end if;

  select m.* into v_latest
  from public.text_conversation_messages m
  where m.organization_id = p_organization_id
    and m.direction = 'in'
    and m.from_number is not null
  order by m.created_at desc, m.id desc
  limit 1;
  if not found then
    return query select 'no_number'::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  if p_expected_to is not null and v_latest.from_number <> p_expected_to then
    return query select 'number_changed'::text, null::uuid, v_latest.from_number, null::text, null::text;
    return;
  end if;

  -- Read, not locked (lock order: the number's lock comes before the
  -- client's). desk_confirm_conversation_text checks again under it.
  select c.* into v_contact
  from public.contact_phone_numbers c
  where c.phone_e164 = v_latest.from_number
    and c.organization_id = p_organization_id;
  if not found then
    return query select 'no_number'::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  if not v_contact.texting_enabled then
    return query select 'texting_off'::text, null::uuid, v_latest.from_number, null::text, null::text;
    return;
  end if;
  if public.sms_is_opted_out(v_latest.from_number) then
    return query select 'opted_out'::text, null::uuid, v_latest.from_number, null::text, null::text;
    return;
  end if;

  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number,
      author_id, request_id, answers_pending_ids, created_at)
  values
    (v_latest.conversation_id, p_organization_id, 'out', p_body,
      coalesce(p_from_number, v_latest.to_number), v_latest.from_number, p_author_id, p_request_id,
      array(
        select m.id from public.text_conversation_messages m
        where m.organization_id = p_organization_id and m.pending_state = 'pending'
      ),
      p_at)
  returning id into v_id;

  return query select 'claimed'::text, v_id, v_latest.from_number, null::text, null::text;
end;
$$;

revoke execute on function public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz, text, text)
  from public, anon, authenticated;
grant execute on function public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz, text, text)
  to service_role;

create or replace function public.desk_start_text_retry(
  p_organization_id uuid,
  p_conversation_message_id uuid,
  p_author_id uuid,
  p_at timestamptz,
  p_from_number text
)
returns table (
  out_status text,
  out_conversation_message_id uuid,
  out_to_number text,
  out_body text,
  out_send_state text
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_failed public.text_conversation_messages%rowtype;
  v_retry public.text_conversation_messages%rowtype;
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
    return query select 'not_found'::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  -- The first retry comes back even if a late callback has since moved
  -- the original to 'delivered'.
  select m.* into v_retry
  from public.text_conversation_messages m
  where m.retry_of_id = v_failed.id;
  if found then
    return query select 'duplicate'::text, v_retry.id, null::text, null::text,
      public.desk_claim_send_state(v_retry, p_at);
    return;
  end if;

  if v_failed.delivery_status is null or v_failed.delivery_status not in ('failed', 'undelivered') then
    return query select 'not_failed'::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;

  -- Read, not locked; desk_confirm_conversation_text checks again under
  -- the number's lock right before the send.
  select c.* into v_contact
  from public.contact_phone_numbers c
  where c.phone_e164 = v_failed.to_number
    and c.organization_id = p_organization_id;
  if not found then
    return query select 'no_number'::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  if not v_contact.texting_enabled then
    return query select 'texting_off'::text, null::uuid, v_failed.to_number, null::text, null::text;
    return;
  end if;
  if public.sms_is_opted_out(v_failed.to_number) then
    return query select 'opted_out'::text, null::uuid, v_failed.to_number, null::text, null::text;
    return;
  end if;

  -- A quick reply's retry answers what the original answered (a claim
  -- from before answers_pending_ids: the texts pending up to it). A
  -- Ticket reply's answers none.
  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number, ticket_id,
      author_id, retry_of_id, answers_pending_ids, created_at)
  values
    (v_failed.conversation_id, p_organization_id, 'out', v_failed.body,
      coalesce(p_from_number, v_failed.from_number), v_failed.to_number, v_failed.ticket_id,
      p_author_id, v_failed.id,
      case when v_failed.ticket_id is null then coalesce(v_failed.answers_pending_ids, array(
        select m.id from public.text_conversation_messages m
        where m.organization_id = p_organization_id
          and m.pending_state = 'pending'
          and m.created_at <= v_failed.created_at
      )) end,
      p_at)
  returning id into v_retry_id;

  return query select 'claimed'::text, v_retry_id, v_failed.to_number, v_failed.body, null::text;
end;
$$;

revoke execute on function public.desk_start_text_retry(uuid, uuid, uuid, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.desk_start_text_retry(uuid, uuid, uuid, timestamptz, text)
  to service_role;

-- Re-check a claimed quick reply or Try again right before the Twilio call
-- (see header, 1). out_status: 'confirmed' (send to out_to_number; the
-- claim is now the reservation), 'no_number' (not saved to this client
-- now), 'texting_off', 'opted_out', or 'not_found' (no such unfinished
-- claim). The desk finishes anything but 'confirmed' as not sent.
create or replace function public.desk_confirm_conversation_text(
  p_conversation_message_id uuid,
  p_organization_id uuid
)
returns table (out_status text, out_to_number text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.text_conversation_messages%rowtype;
  v_owner uuid;
  v_texting boolean;
  v_status text;
begin
  select m.* into v_row
  from public.text_conversation_messages m
  where m.id = p_conversation_message_id
    and m.organization_id = p_organization_id
    and m.direction = 'out';
  if not found or v_row.to_number is null then
    return query select 'not_found'::text, null::text;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_row.to_number, 0));

  -- Locked and read again under the number's lock.
  select m.* into v_row
  from public.text_conversation_messages m
  where m.id = p_conversation_message_id
  for update;
  if not found or v_row.provider_message_id is not null or v_row.send_finished_at is not null then
    return query select 'not_found'::text, null::text;
    return;
  end if;

  select c.organization_id, c.texting_enabled into v_owner, v_texting
  from public.contact_phone_numbers c
  where c.phone_e164 = v_row.to_number
  for update;
  if v_owner is null or v_owner <> p_organization_id then
    v_status := 'no_number';
  elsif not v_texting then
    v_status := 'texting_off';
  elsif public.sms_is_opted_out(v_row.to_number) then
    v_status := 'opted_out';
  else
    v_status := 'confirmed';
    update public.text_conversation_messages m
    set sending_at = now()
    where m.id = v_row.id;
  end if;

  return query select v_status, case when v_status = 'confirmed' then v_row.to_number end;
end;
$$;

revoke execute on function public.desk_confirm_conversation_text(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.desk_confirm_conversation_text(uuid, uuid) to service_role;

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
  if p_provider_message_id is not null then
    -- Before the row lock, as desk_record_text_delivery takes them.
    perform pg_advisory_xact_lock(hashtextextended('text_delivery:' || p_provider_message_id, 0));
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
    -- Only an unfinished claim that never got a MessageSid can be taken back.
    delete from public.text_conversation_messages m
    where m.id = v_reply.id and m.provider_message_id is null and m.send_finished_at is null;
    update public.text_conversation_messages m
    set sending_at = null
    where m.id = v_reply.id;
    return;
  end if;

  update public.text_conversation_messages m
  set provider_message_id = coalesce(p_provider_message_id, m.provider_message_id),
      delivery_status = case
        when p_provider_message_id is null then m.delivery_status
        else coalesce(m.delivery_status, 'queued')
      end,
      delivery_status_at = case
        when p_provider_message_id is null then m.delivery_status_at
        else coalesce(m.delivery_status_at, p_at)
      end,
      sending_at = null,
      send_finished_at = coalesce(m.send_finished_at, p_at)
  where m.id = v_reply.id;
  if p_provider_message_id is not null then
    perform public.desk_apply_early_text_delivery(v_reply.id);
  end if;

  -- Kept (sent or maybe sent): now it counts for the Inbox's order.
  update public.text_conversations tc
  set last_message_at = greatest(tc.last_message_at, v_reply.created_at)
  where tc.id = v_reply.conversation_id;

  if v_reply.ticket_id is not null then
    return;
  end if;

  -- Only the texts pending when it was claimed, if still pending. A claim
  -- from before answers_pending_ids has no list: the old cutoff applies.
  update public.text_conversation_messages m
  set pending_state = 'answered'
  where m.organization_id = v_reply.organization_id
    and m.pending_state = 'pending'
    and case
      when v_reply.answers_pending_ids is null then m.created_at <= v_reply.created_at
      else m.id = any (v_reply.answers_pending_ids)
    end;
end;
$$;

create or replace function public.desk_record_ticket_reply_text(
  p_outbound_id uuid,
  p_provider_message_id text,
  p_ticket_id uuid,
  p_ticket_message_id uuid,
  p_organization_id uuid,
  p_body text,
  p_author_id uuid,
  p_at timestamptz,
  p_from_number text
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
  v_id uuid;
begin
  if p_provider_message_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('text_delivery:' || p_provider_message_id, 0));
  end if;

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
  if p_from_number is null then
    select m.to_number into v_business_number
    from public.text_conversation_messages m
    where m.conversation_id = v_conversation_id and m.direction = 'in'
    order by m.created_at desc, m.id desc
    limit 1;
  end if;

  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number, provider_message_id,
      delivery_status, delivery_status_at, ticket_id, ticket_message_id, author_id, send_finished_at,
      created_at)
  values
    (v_conversation_id, p_organization_id, 'out', p_body, coalesce(p_from_number, v_business_number),
      v_outbound.to_number, p_provider_message_id, 'queued', p_at, p_ticket_id, p_ticket_message_id,
      p_author_id, p_at, p_at)
  on conflict do nothing
  returning id into v_id;
  if v_id is not null then
    perform public.desk_apply_early_text_delivery(v_id);
  end if;
end;
$$;

revoke execute on function public.desk_record_ticket_reply_text(uuid, text, uuid, uuid, uuid, text, uuid, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.desk_record_ticket_reply_text(uuid, text, uuid, uuid, uuid, text, uuid, timestamptz, text)
  to service_role;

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

  -- A text to one of this client's numbers is being sent right now (a
  -- Ticket reply's reservation, set by desk_confirm_client_text, or a quick
  -- reply's or Try again's, set by desk_confirm_conversation_text, both
  -- under the number's lock, which this save holds): don't remove the
  -- number or turn its texting off under it. The admin saves again in a
  -- moment.
  if exists (
    select 1
    from public.contact_phone_numbers c
    where c.organization_id = p_organization_id
      and not exists (
        select 1
        from jsonb_to_recordset(p_numbers) as w(phone_e164 text, texting_enabled boolean)
        where w.phone_e164 = c.phone_e164
          and coalesce(w.texting_enabled, true)
      )
      and (
        exists (
          select 1
          from public.outbound_client_texts o
          where o.to_number = c.phone_e164
            and o.organization_id = p_organization_id
            and o.outcome = 'sending'
            and o.sending_at >= now() - interval '60 seconds'
        )
        or exists (
          select 1
          from public.text_conversation_messages m
          where m.to_number = c.phone_e164
            and m.organization_id = p_organization_id
            and m.direction = 'out'
            and m.sending_at >= now() - interval '60 seconds'
        )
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

-- 8. The Ticket opens at the first text's received time (its opener), so the
--    timeline never runs backward; last activity stays the convert time.
create or replace function public.desk_convert_pending_texts(
  p_organization_id uuid,
  p_pending_group_id uuid,
  p_title text,
  p_at timestamptz
)
returns table (out_status text, out_ticket_id uuid, out_ticket jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_text public.text_conversation_messages%rowtype;
  v_ticket_id uuid;
  v_message_id uuid;
  v_moved integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  if not exists (
    select 1 from public.text_conversation_messages m
    where m.organization_id = p_organization_id
      and m.pending_group_id = p_pending_group_id
      and m.direction = 'in'
  ) then
    return query select 'not_found'::text, null::uuid, null::jsonb;
    return;
  end if;

  for v_text in
    select m.* from public.text_conversation_messages m
    where m.organization_id = p_organization_id
      and m.pending_group_id = p_pending_group_id
      and m.direction = 'in'
      and m.ticket_id is null
      and m.pending_state in ('pending', 'answered', 'archived')
    order by m.created_at, m.id
    for update
  loop
    if v_ticket_id is null then
      insert into public.tickets
        (organization_id, created_by, type, channel, status, priority, category,
          title, description, last_activity_at, created_at)
      values
        (p_organization_id, null, 'request', 'text', 'open', 'normal', null,
          coalesce(nullif(btrim(p_title), ''), 'Text message'), v_text.body,
          greatest(p_at, v_text.created_at), least(v_text.created_at, p_at))
      returning id into v_ticket_id;
      v_message_id := null;
    else
      insert into public.ticket_messages
        (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
      values
        (v_ticket_id, p_organization_id, null, 'public', 'text', v_text.body, false, v_text.created_at)
      returning id into v_message_id;
    end if;

    update public.text_conversation_messages m
    set ticket_id = v_ticket_id,
        ticket_message_id = v_message_id,
        pending_state = 'converted'
    where m.id = v_text.id;

    update public.inbound_texts i
    set ticket_id = v_ticket_id,
        message_id = v_message_id,
        opens_ticket = v_message_id is null
    where i.conversation_message_id = v_text.id;

    v_moved := v_moved + 1;
  end loop;

  if v_moved = 0 then
    return query
    select 'already_in_ticket'::text, m.ticket_id, null::jsonb
    from public.text_conversation_messages m
    where m.organization_id = p_organization_id
      and m.pending_group_id = p_pending_group_id
      and m.ticket_id is not null
    order by m.created_at desc, m.id desc
    limit 1;
    if not found then
      -- A group whose texts left no Ticket behind (it was deleted).
      return query select 'not_found'::text, null::uuid, null::jsonb;
    end if;
    return;
  end if;

  insert into public.ticket_follow_ups (ticket_id, kind) values (v_ticket_id, 'convert');

  return query
  select 'converted'::text, v_ticket_id,
    to_jsonb(t) || jsonb_build_object('organizations', jsonb_build_object('name', o.name))
  from public.tickets t
  join public.organizations o on o.id = t.organization_id
  where t.id = v_ticket_id;
end;
$$;
