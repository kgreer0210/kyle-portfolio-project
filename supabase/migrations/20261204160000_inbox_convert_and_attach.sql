-- Convert to Ticket and Add to Ticket from the Inbox (#188, spec #184).
-- Add-only: nothing is dropped; one check constraint is widened.
--
-- 1. ticket_follow_ups.kind gains 'convert': a converted Ticket's triage
--    and Notion task run after the response and, when they fail, are
--    resumed by converting again or by the daily sweep, like an Unmatched
--    assignment's.
-- 2. desk_convert_pending_texts: a client's pending group opens a Text
--    Ticket, in one transaction.
-- 3. desk_attach_pending_texts: a client's pending group joins one of that
--    client's Tickets, in one transaction.
--
-- Both take the client's intake lock ('text_intake:' || organization_id),
-- the one desk_receive_client_text and desk_start_conversation_reply take,
-- so a convert, an attach, a quick reply and an arriving text of one
-- client never interleave, and a double-submit finds the first one's
-- result. Texts that are in a Ticket already are never moved again.
-- Like every desk function: security invoker, service role only.

alter table public.ticket_follow_ups drop constraint if exists ticket_follow_ups_kind_check;
alter table public.ticket_follow_ups
  add constraint ticket_follow_ups_kind_check check (kind in ('split', 'assignment', 'convert'));

-- Convert to Ticket. The group's inbound texts that are in no Ticket yet
-- (pending, answered or archived) open a Text Ticket with no author: the
-- oldest is its opener (title p_title, description its body; its claim is
-- the opener, inbound_texts.opens_ticket) and the rest are public client
-- messages at their own times. Each text's claim links to the Ticket, so
-- Kyle's replies are texted back to the number. The texts are marked
-- 'converted' and the Ticket's 'convert' follow-up is recorded. out_status:
--   'converted'          out_ticket is the new Ticket's row with
--                        organizations.name (no read after the commit).
--   'already_in_ticket'  nothing in the group was left (a double-submit,
--                        or Add to Ticket got there first); out_ticket_id
--                        is where its latest text went.
--   'not_found'          the client has no such group.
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
          title, description, last_activity_at)
      values
        (p_organization_id, null, 'request', 'text', 'open', 'normal', null,
          coalesce(nullif(btrim(p_title), ''), 'Text message'), v_text.body, p_at)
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

-- Add to Ticket. The group's inbound texts that are in no Ticket yet join
-- p_ticket_id (which must be p_organization_id's) as public client
-- messages at their own times, marked 'attached', with their claims linked.
-- The Ticket's last activity is bumped and a Waiting-on-client or Done
-- Ticket reopens to Open (statusAfterReply); a Done one also marks its
-- Notion task's reset pending, as desk_post_ticket_reply does. out_status:
--   'attached'           out_ticket is the Ticket's row before the update
--                        (with organizations.name); out_previous_status
--                        its state then.
--   'already_in_ticket'  nothing in the group was left; out_ticket_id is
--                        where its latest text went.
--   'not_found'          the client has no such group.
--   'ticket_not_found'   no such Ticket, or another client's: nothing moved.
create or replace function public.desk_attach_pending_texts(
  p_organization_id uuid,
  p_pending_group_id uuid,
  p_ticket_id uuid,
  p_at timestamptz
)
returns table (
  out_status text,
  out_ticket_id uuid,
  out_ticket jsonb,
  out_previous_status public.ticket_status
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_ticket public.tickets%rowtype;
  v_text public.text_conversation_messages%rowtype;
  v_message_id uuid;
  v_ids uuid[];
  v_reopens boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  if not exists (
    select 1 from public.text_conversation_messages m
    where m.organization_id = p_organization_id
      and m.pending_group_id = p_pending_group_id
      and m.direction = 'in'
  ) then
    return query select 'not_found'::text, null::uuid, null::jsonb, null::public.ticket_status;
    return;
  end if;

  select coalesce(array_agg(x.id order by x.created_at, x.id), '{}') into v_ids
  from (
    select m.id, m.created_at from public.text_conversation_messages m
    where m.organization_id = p_organization_id
      and m.pending_group_id = p_pending_group_id
      and m.direction = 'in'
      and m.ticket_id is null
      and m.pending_state in ('pending', 'answered', 'archived')
    for update
  ) x;

  if cardinality(v_ids) = 0 then
    return query
    select 'already_in_ticket'::text, m.ticket_id, null::jsonb, null::public.ticket_status
    from public.text_conversation_messages m
    where m.organization_id = p_organization_id
      and m.pending_group_id = p_pending_group_id
      and m.ticket_id is not null
    order by m.created_at desc, m.id desc
    limit 1;
    if not found then
      return query select 'not_found'::text, null::uuid, null::jsonb, null::public.ticket_status;
    end if;
    return;
  end if;

  select t.* into v_ticket
  from public.tickets t
  where t.id = p_ticket_id
    and t.organization_id = p_organization_id
  for update;
  if not found then
    return query select 'ticket_not_found'::text, null::uuid, null::jsonb, null::public.ticket_status;
    return;
  end if;

  for v_text in
    select m.* from public.text_conversation_messages m
    where m.id = any (v_ids)
    order by m.created_at, m.id
  loop
    insert into public.ticket_messages
      (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values
      (v_ticket.id, p_organization_id, null, 'public', 'text', v_text.body, false, v_text.created_at)
    returning id into v_message_id;

    update public.text_conversation_messages m
    set ticket_id = v_ticket.id,
        ticket_message_id = v_message_id,
        pending_state = 'attached'
    where m.id = v_text.id;

    update public.inbound_texts i
    set ticket_id = v_ticket.id,
        message_id = v_message_id,
        opens_ticket = false
    where i.conversation_message_id = v_text.id;
  end loop;

  v_reopens := v_ticket.status in ('waiting_on_client', 'done');
  update public.tickets t
  set last_activity_at = greatest(t.last_activity_at, p_at),
      status = case when v_reopens then 'open' else t.status end,
      done_at = case when v_reopens then null else t.done_at end
  where t.id = v_ticket.id;

  if v_reopens and v_ticket.status = 'done' then
    perform public.desk_mark_notion_task_reset(v_ticket.id);
  end if;

  return query
  select 'attached'::text, v_ticket.id,
    to_jsonb(v_ticket) || jsonb_build_object('organizations', jsonb_build_object('name', o.name)),
    v_ticket.status
  from public.organizations o
  where o.id = p_organization_id;
end;
$$;

revoke execute on function public.desk_convert_pending_texts(uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_convert_pending_texts(uuid, uuid, text, timestamptz)
  to service_role;
revoke execute on function public.desk_attach_pending_texts(uuid, uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_attach_pending_texts(uuid, uuid, uuid, timestamptz)
  to service_role;
