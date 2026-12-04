-- Approving a held conversation (#178, spec #176, ADR-0003): Kyle's `#ok`
-- (or, later, the admin's Approve) turns a client's held texts into one
-- Text Ticket.
--
-- 1. relay_replies takes the rejection reason 'held_answered' (`#ok` on a
--    conversation Kyle already answered: no Ticket).
-- 2. desk_approve_held_conversation: the approval in one transaction.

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
      'unconfirmed_alert',
      'held_ignored',
      'held_not_sendable',
      'not_held_alert',
      'unknown_held',
      'held_not_supported',
      'held_answered'
    )
  );

-- Approve a held conversation into one Text Ticket, as one transaction.
-- With a Relay reply (p_relay_provider_message_id not null), its
-- relay_replies row (outcome 'approved') is written with the approval and
-- checked first. Without one it is an admin approval (p_settled_by is the
-- admin): no reply row, and the follow-up owes Kyle no numbered alert.
-- out_status is:
--   'approved'         the conversation was held: a Text Ticket (Channel
--                      text, no author) opened from its oldest held text
--                      (p_titles: each held text's title, by held_texts.id),
--                      the later texts joined it as client messages, each
--                      text's inbound_texts claim links to it (the oldest
--                      as opens_ticket), Kyle's p_reply_body was posted as
--                      his public message (out_reply_message_id), the
--                      conversation is approved with the Ticket, and the
--                      Ticket's 'approval' follow-up is recorded;
--   'already_approved' approved before: nothing opened; out_ticket is its
--                      Ticket (a Relay reply's row is still written);
--   'duplicate'        the Relay reply is already logged: nothing written;
--   'not_found'        no such conversation (or its Ticket is gone);
--   'answered' / 'ignored'  settled another way: nothing written.
-- out_ticket carries organizations.name, so the desk needs no read after
-- the commit that could fail and leave the follow-up for a retry to find.
-- It takes the client's intake lock (as desk_hold_client_text does) before
-- the conversation's row, so a client text arriving meanwhile either joins
-- the conversation first (and so the Ticket) or, after, sees the Ticket as
-- active and joins it: it can't start a new held conversation instead.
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

revoke execute on function public.desk_approve_held_conversation(
  uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.desk_approve_held_conversation(
  uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz
) to service_role;
