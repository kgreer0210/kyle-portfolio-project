-- Inbox quick replies and No reply needed (#187, spec #184). Add-only: one
-- column and three functions, nothing dropped.
--
-- 1. text_conversation_messages.request_id: the reply box makes one ID per
--    draft, so a double-submitted reply is claimed (and texted) once.
-- 2. desk_start_conversation_reply: claim Kyle's quick reply to the number
--    that last texted in the client's conversation.
-- 3. desk_finish_conversation_reply: record what became of it, and mark
--    the client's Pending texts answered when it went out.
-- 4. desk_archive_pending_group: No reply needed.
--
-- Like every desk function: security invoker, service role only.

alter table public.text_conversation_messages
  add column if not exists request_id uuid;
alter table public.text_conversation_messages
  drop constraint if exists text_conversation_messages_request_id_key;
alter table public.text_conversation_messages
  add constraint text_conversation_messages_request_id_key unique (request_id);

-- Claim a quick reply, under the client's intake lock (so it serializes with
-- the client's incoming texts and with a double-submit):
--   'duplicate'   p_request_id was claimed before: nothing new is written;
--                 the earlier reply's row comes back.
--   'no_number'   no client text yet, or the number that last texted is no
--                 longer saved to this client.
--   'texting_off' that number has texting turned off in Client setup.
--   'opted_out'   that number texted STOP (sms_is_opted_out).
--   'claimed'     an outbound conversation text with no MessageSid yet;
--                 out_to_number is where to send it.
-- The number's contact row is read, not locked: desk_receive_client_text
-- takes the number's lock before this intake lock, so locking it here could
-- deadlock. The desk's gateway wrapper re-checks opt-out and texting-off
-- right before the send.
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

  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number,
      author_id, request_id, created_at)
  values
    (v_latest.conversation_id, p_organization_id, 'out', p_body, v_latest.to_number,
      v_latest.from_number, p_author_id, p_request_id, p_at)
  returning id into v_id;

  update public.text_conversations tc
  set last_message_at = greatest(tc.last_message_at, p_at)
  where tc.id = v_latest.conversation_id;

  return query select 'claimed'::text, v_id, v_latest.from_number, null::text;
end;
$$;

-- Finish a claimed reply, in one transaction:
--   'sent'      save Twilio's MessageSid with status 'queued', and mark the
--               client's Pending texts received up to the reply answered.
--   'uncertain' the send timed out and may have gone out: answered too, no
--               MessageSid.
--   'not_sent'  remove the claim (nothing went out), so a retry can send.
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

  update public.text_conversation_messages m
  set pending_state = 'answered'
  where m.organization_id = v_reply.organization_id
    and m.pending_state = 'pending'
    and m.created_at <= v_reply.created_at;
end;
$$;

-- No reply needed: archive whatever of the group is still pending, as one
-- conditional update. 'already_handled' when nothing was left pending (a
-- double-submit, or a reply or convert got there first); 'not_found' when
-- the client has no such group.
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

revoke execute on function public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz)
  to service_role;
revoke execute on function public.desk_finish_conversation_reply(uuid, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_finish_conversation_reply(uuid, text, text, timestamptz)
  to service_role;
revoke execute on function public.desk_archive_pending_group(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.desk_archive_pending_group(uuid, uuid)
  to service_role;
