-- Inbox review fixes (spec #184). Add-only: one column and five replaced
-- functions, nothing dropped. The earlier Inbox migrations stay as they
-- were; these replacements win because this file runs after them.
--
-- 1. text_conversation_messages.answers_pending_ids: the Pending texts a
--    quick reply (or its Try again) answers once it goes out, recorded at
--    its claim under the client's intake lock. A text assigned from
--    Unmatched while the send is in flight keeps its older received time
--    but was never in view, so it stays pending.
-- 2. desk_receive_client_text: a late-committing older text never moves a
--    Ticket's last activity backward (greatest, as the conversation does).
-- 3. desk_start_conversation_reply, desk_start_text_retry: record (1), and
--    no longer advance the conversation's last_message_at at the claim.
--    A Try again returns the existing retry before checking the original's
--    status, so a late 'delivered' callback can't turn a double-submit
--    into 'not_failed'.
-- 4. desk_finish_conversation_reply: advances last_message_at only for a
--    reply it keeps (sent or uncertain), and answers only (1).
-- 5. desk_archive_pending_group: takes the client's intake lock first, so
--    No reply needed serializes with an incoming or assigned text joining
--    the group.
--
-- Like every desk function: security invoker, service role only.

alter table public.text_conversation_messages
  add column if not exists answers_pending_ids uuid[];

create or replace function public.desk_receive_client_text(
  p_provider_message_id text,
  p_from_number text,
  p_to_number text,
  p_received_at timestamptz,
  p_organization_id uuid,
  p_body text
)
returns table (
  out_status text,
  out_ticket jsonb,
  out_previous_status public.ticket_status,
  out_message_id uuid,
  out_conversation_message_id uuid,
  out_pending_group_id uuid
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_owner uuid;
  v_ticket public.tickets%rowtype;
  v_conversation_id uuid;
  v_message_id uuid;
  v_conversation_message_id uuid;
  v_group uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || p_from_number, 0));

  if exists (
    select 1 from public.inbound_texts i where i.provider_message_id = p_provider_message_id
  ) then
    return query select 'duplicate'::text, null::jsonb, null::public.ticket_status, null::uuid, null::uuid, null::uuid;
    return;
  end if;

  select c.organization_id into v_owner
  from public.contact_phone_numbers c
  where c.phone_e164 = p_from_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'rerouted'::text, null::jsonb, null::public.ticket_status, null::uuid, null::uuid, null::uuid;
    return;
  end if;

  -- One client text per client at a time: where it goes is decided under
  -- this lock, never from the desk's earlier read.
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  insert into public.inbound_texts (provider_message_id, from_number, received_at)
  values (p_provider_message_id, p_from_number, p_received_at)
  on conflict (provider_message_id) do nothing;
  if not found then
    return query select 'duplicate'::text, null::jsonb, null::public.ticket_status, null::uuid, null::uuid, null::uuid;
    return;
  end if;

  insert into public.text_conversations as tc (organization_id, last_message_at)
  values (p_organization_id, p_received_at)
  on conflict (organization_id) do update
    set last_message_at = greatest(tc.last_message_at, excluded.last_message_at)
  returning tc.id into v_conversation_id;

  select t.* into v_ticket
  from public.tickets t
  where t.organization_id = p_organization_id
    and t.status in ('open', 'waiting_on_client')
  order by t.last_activity_at desc, t.created_at desc
  limit 1
  for update;

  if found then
    insert into public.ticket_messages
      (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values
      (v_ticket.id, p_organization_id, null, 'public', 'text', p_body, false, p_received_at)
    returning id into v_message_id;

    insert into public.text_conversation_messages
      (conversation_id, organization_id, direction, body, from_number, to_number,
        provider_message_id, ticket_id, ticket_message_id, created_at)
    values
      (v_conversation_id, p_organization_id, 'in', p_body, p_from_number, p_to_number,
        p_provider_message_id, v_ticket.id, v_message_id, p_received_at)
    returning id into v_conversation_message_id;

    update public.inbound_texts i
    set ticket_id = v_ticket.id,
        message_id = v_message_id,
        conversation_message_id = v_conversation_message_id
    where i.provider_message_id = p_provider_message_id;

    update public.tickets t
    set last_activity_at = greatest(t.last_activity_at, p_received_at),
        status = case when t.status = 'waiting_on_client' then 'open' else t.status end
    where t.id = v_ticket.id;

    return query
    select 'joined'::text,
      to_jsonb(v_ticket) || jsonb_build_object('organizations', jsonb_build_object('name', o.name)),
      v_ticket.status,
      v_message_id,
      v_conversation_message_id,
      null::uuid
    from public.organizations o
    where o.id = p_organization_id;
    return;
  end if;

  -- A Pending text: it joins the client's current pending group, if any.
  select m.pending_group_id into v_group
  from public.text_conversation_messages m
  where m.conversation_id = v_conversation_id
    and m.pending_state = 'pending'
  order by m.created_at desc
  limit 1;
  if v_group is null then
    v_group := gen_random_uuid();
  end if;

  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number,
      provider_message_id, pending_state, pending_group_id, created_at)
  values
    (v_conversation_id, p_organization_id, 'in', p_body, p_from_number, p_to_number,
      p_provider_message_id, 'pending', v_group, p_received_at)
  returning id into v_conversation_message_id;

  update public.inbound_texts i
  set conversation_message_id = v_conversation_message_id
  where i.provider_message_id = p_provider_message_id;

  return query
  select 'pending'::text, null::jsonb, null::public.ticket_status, null::uuid,
    v_conversation_message_id, v_group;
end;
$$;

create or replace function public.desk_start_conversation_reply(
  p_organization_id uuid,
  p_request_id uuid,
  p_body text,
  p_author_id uuid,
  p_at timestamptz
)
returns table (
  out_status text,
  out_conversation_message_id uuid,
  out_to_number text,
  out_provider_message_id text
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
    return query select 'duplicate'::text, v_existing.id, v_existing.to_number, v_existing.provider_message_id;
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
    return query select 'no_number'::text, null::uuid, null::text, null::text;
    return;
  end if;

  select c.* into v_contact
  from public.contact_phone_numbers c
  where c.phone_e164 = v_latest.from_number
    and c.organization_id = p_organization_id;
  if not found then
    return query select 'no_number'::text, null::uuid, null::text, null::text;
    return;
  end if;
  if not v_contact.texting_enabled then
    return query select 'texting_off'::text, null::uuid, v_latest.from_number, null::text;
    return;
  end if;
  if public.sms_is_opted_out(v_latest.from_number) then
    return query select 'opted_out'::text, null::uuid, v_latest.from_number, null::text;
    return;
  end if;

  -- The Pending texts this reply answers once it goes out: those pending
  -- now, under the intake lock. A text assigned while it sends isn't one.
  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number,
      author_id, request_id, answers_pending_ids, created_at)
  values
    (v_latest.conversation_id, p_organization_id, 'out', p_body, v_latest.to_number,
      v_latest.from_number, p_author_id, p_request_id,
      array(
        select m.id from public.text_conversation_messages m
        where m.organization_id = p_organization_id and m.pending_state = 'pending'
      ),
      p_at)
  returning id into v_id;

  return query select 'claimed'::text, v_id, v_latest.from_number, null::text;
end;
$$;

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
  -- The first retry comes back even if a late callback has since moved
  -- the original to 'delivered'.
  select m.id into v_retry_id
  from public.text_conversation_messages m
  where m.retry_of_id = v_failed.id;
  if found then
    return query select 'duplicate'::text, v_retry_id, null::text, null::text;
    return;
  end if;

  if v_failed.delivery_status is null or v_failed.delivery_status not in ('failed', 'undelivered') then
    return query select 'not_failed'::text, null::uuid, null::text, null::text;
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

  -- A quick reply's retry answers the texts pending now (see
  -- desk_start_conversation_reply); a Ticket reply's answers none.
  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number, ticket_id,
      author_id, retry_of_id, answers_pending_ids, created_at)
  values
    (v_failed.conversation_id, p_organization_id, 'out', v_failed.body, v_failed.from_number,
      v_failed.to_number, v_failed.ticket_id, p_author_id, v_failed.id,
      case when v_failed.ticket_id is null then array(
        select m.id from public.text_conversation_messages m
        where m.organization_id = p_organization_id and m.pending_state = 'pending'
      ) end,
      p_at)
  returning id into v_retry_id;

  return query select 'claimed'::text, v_retry_id, v_failed.to_number, v_failed.body;
end;
$$;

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

  -- Kept (sent or maybe sent): now it counts for the Inbox's order.
  update public.text_conversations tc
  set last_message_at = greatest(tc.last_message_at, v_reply.created_at)
  where tc.id = v_reply.conversation_id;

  if v_reply.ticket_id is not null then
    return;
  end if;

  -- Only the texts pending when it was claimed, if still pending. A claim
  -- from before this migration has no list: the old cutoff applies.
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

create or replace function public.desk_archive_pending_group(
  p_organization_id uuid,
  p_pending_group_id uuid
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_count integer;
begin
  -- Under the client's intake lock, like an incoming text or an
  -- assignment choosing this group: either it lands before and is
  -- archived with the group, or it starts a new group.
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  update public.text_conversation_messages m
  set pending_state = 'archived'
  where m.organization_id = p_organization_id
    and m.pending_group_id = p_pending_group_id
    and m.pending_state = 'pending';
  get diagnostics v_count = row_count;
  if v_count > 0 then
    return 'archived';
  end if;
  if exists (
    select 1 from public.text_conversation_messages m
    where m.organization_id = p_organization_id and m.pending_group_id = p_pending_group_id
  ) then
    return 'already_handled';
  end if;
  return 'not_found';
end;
$$;

revoke execute on function public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)
  from public, anon, authenticated;
grant execute on function public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)
  to service_role;
revoke execute on function public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz)
  to service_role;
revoke execute on function public.desk_start_text_retry(uuid, uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_start_text_retry(uuid, uuid, uuid, timestamptz)
  to service_role;
revoke execute on function public.desk_finish_conversation_reply(uuid, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_finish_conversation_reply(uuid, text, text, timestamptz)
  to service_role;
revoke execute on function public.desk_archive_pending_group(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.desk_archive_pending_group(uuid, uuid)
  to service_role;
