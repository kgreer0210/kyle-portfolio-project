-- Unmatched assignment lands as Pending texts (#192, spec #184). Add-only:
-- desk_assign_unmatched_texts stays in the database, unused, so rolling
-- back the app needs no schema change.
--
-- desk_assign_unmatched_texts_to_conversation assigns a pending Unmatched
-- text to a client in one transaction: it saves the number to a contact
-- (refused if another client has it), then moves every pending Unmatched
-- text from that number, oldest first, into the client's text
-- conversation as Pending texts, in the client's current pending group
-- (or a new one), links their inbound_texts claims to them and marks them
-- assigned. No Ticket, no ticket_follow_ups row: triage and the Notion
-- task wait until Kyle converts. The desk sends the welcome text after
-- the response when the number was newly saved (out_saved_contact).
--
-- Locks, in the order every desk function takes them: the per-number
-- lock (as desk_record_unmatched_text and desk_receive_client_text), the
-- client's contact_phone_numbers lock (as replace_contact_phones), then
-- the client's intake lock (as desk_receive_client_text), so the pending
-- group is decided against what earlier texts committed. A text arriving
-- during the assignment either is moved by it or, once the number is
-- saved, is routed as a client text and joins the same pending group.
--
-- out_status: 'assigned', 'not_found', 'assigned_already',
-- 'ignored_already' or 'number_taken'.
create or replace function public.desk_assign_unmatched_texts_to_conversation(
  p_unmatched_text_id uuid,
  p_organization_id uuid,
  p_contact_name text,
  p_at timestamptz
)
returns table (
  out_status text,
  out_saved_contact boolean,
  out_moved integer,
  out_pending_group_id uuid
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_text public.unmatched_texts%rowtype;
  v_from_number text;
  v_owner uuid;
  v_saved boolean := false;
  v_conversation_id uuid;
  v_group uuid;
  v_moved integer := 0;
  v_conversation_message_id uuid;
  v_pending record;
begin
  -- One assignment per sender number at a time, taken before any row lock.
  -- (from_number never changes, so reading it unlocked is safe.)
  select u.from_number into v_from_number
  from public.unmatched_texts u
  where u.id = p_unmatched_text_id;
  if not found then
    return query select 'not_found'::text, false, 0, null::uuid;
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || v_from_number, 0));

  select * into v_text
  from public.unmatched_texts u
  where u.id = p_unmatched_text_id
  for update;
  if not found then
    return query select 'not_found'::text, false, 0, null::uuid;
    return;
  end if;
  if v_text.outcome <> 'pending' then
    return query select (v_text.outcome || '_already')::text, false, 0, null::uuid;
    return;
  end if;

  -- Serialized with replace_contact_phones for this client.
  perform pg_advisory_xact_lock(
    hashtextextended('contact_phone_numbers:' || p_organization_id::text, 0)
  );

  select c.organization_id into v_owner
  from public.contact_phone_numbers c
  where c.phone_e164 = v_text.from_number;
  if found and v_owner <> p_organization_id then
    return query select 'number_taken'::text, false, 0, null::uuid;
    return;
  end if;
  if not found then
    insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
    values (p_organization_id, p_contact_name, v_text.from_number)
    on conflict (phone_e164) do nothing;
    if not found then
      -- Another client saved it a moment ago.
      return query select 'number_taken'::text, false, 0, null::uuid;
      return;
    end if;
    v_saved := true;
  end if;

  -- The pending group is decided under the client's intake lock, like a
  -- client text's.
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  insert into public.text_conversations as tc (organization_id, last_message_at)
  values (
    p_organization_id,
    (select max(u.received_at) from public.unmatched_texts u
      where u.from_number = v_text.from_number and u.outcome = 'pending')
  )
  on conflict (organization_id) do update
    set last_message_at = greatest(tc.last_message_at, excluded.last_message_at)
  returning tc.id into v_conversation_id;

  select m.pending_group_id into v_group
  from public.text_conversation_messages m
  where m.conversation_id = v_conversation_id
    and m.pending_state = 'pending'
  order by m.created_at desc
  limit 1;
  if v_group is null then
    v_group := gen_random_uuid();
  end if;

  for v_pending in
    select u.id, u.provider_message_id, u.from_number, u.body, u.received_at
    from public.unmatched_texts u
    where u.from_number = v_text.from_number
      and u.outcome = 'pending'
    order by u.received_at, u.created_at, u.id
    for update
  loop
    insert into public.text_conversation_messages
      (conversation_id, organization_id, direction, body, from_number,
        provider_message_id, pending_state, pending_group_id, created_at)
    values
      (v_conversation_id, p_organization_id, 'in', v_pending.body, v_pending.from_number,
        v_pending.provider_message_id, 'pending', v_group, v_pending.received_at)
    returning id into v_conversation_message_id;

    update public.inbound_texts i
    set conversation_message_id = v_conversation_message_id
    where i.provider_message_id = v_pending.provider_message_id;

    update public.unmatched_texts u
    set outcome = 'assigned',
        organization_id = p_organization_id,
        resolved_at = p_at
    where u.id = v_pending.id;

    v_moved := v_moved + 1;
  end loop;

  return query select 'assigned'::text, v_saved, v_moved, v_group;
end;
$$;

revoke execute on function public.desk_assign_unmatched_texts_to_conversation(uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_assign_unmatched_texts_to_conversation(uuid, uuid, text, timestamptz)
  to service_role;
