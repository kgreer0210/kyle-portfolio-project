-- A client's text to the Business number no longer joins a Logged ticket
-- on arrival. Logged tickets are silent, so Kyle couldn't answer the text
-- there. desk_receive_client_text now joins the most recently active Open
-- or Waiting-on-client Ticket that isn't Logged, or leaves the text
-- pending. Kyle's manual Add to Ticket (desk_attach_pending_texts) is
-- unchanged, and texts already on Logged tickets stay where they are.
--
-- Non-destructive: one replaced function with the same signature, result
-- and lock order, so the code deployed before this keeps working. The
-- authorization, recording and retry functions for texted replies never
-- checked the Ticket's Channel and need no change.
--
-- Undo: a later migration can restore the definition from
-- 20261204190000_inbox_review_fixes.sql (drop the channel condition).
--
-- Like every desk function: security invoker, service role only.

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

  -- Never a Logged ticket: it is silent, so Kyle couldn't answer there.
  select t.* into v_ticket
  from public.tickets t
  where t.organization_id = p_organization_id
    and t.status in ('open', 'waiting_on_client')
    and t.channel <> 'logged'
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

revoke execute on function public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)
  from public, anon, authenticated;
grant execute on function public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)
  to service_role;
