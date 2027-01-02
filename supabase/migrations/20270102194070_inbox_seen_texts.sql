-- Inbox actions only touch the client texts Kyle's page showed. The page
-- has no live updates, so a text that arrived after it loaded used to be
-- answered, archived, converted or added with the rest.
--
-- Every action now carries p_seen_through_id, the newest client text the
-- page showed, and p_seen_count, how many client texts the conversation
-- had up to and including it, in (created_at, id) order. A text assigned
-- from Unmatched keeps its received time and can land before that ID, so
-- a different count means the page is out of date.
--
--   Reply, No reply needed: act only on Pending texts up to that ID.
--   Convert, Add to Ticket: move the whole group, so they refuse
--   ('stale_view') while the group has a text after that ID.
--   All four refuse ('stale_view') when the ID is absent or isn't one of
--   this client's inbound texts, or the count differs. A repeated
--   requestId, and a convert or attach of a group already in a Ticket,
--   still get their first result.
--
-- Add-only: one helper and four new overloads, with no defaults so the
-- older overloads stay unambiguous. The code deployed before this keeps
-- calling those, and the new ones delegate to them under the same intake
-- lock ('text_intake:' || organization_id), taken first as before. No
-- other lock is added.
--
-- Undo: a later migration can drop the four overloads and then
-- desk_check_seen_texts, once no deployed code calls them.
--
-- Like every desk function: security invoker, service role only.

-- 'invalid' (no such inbound text of this client), 'changed' (the count
-- up to it differs) or 'current'. Call under the client's intake lock.
create or replace function public.desk_check_seen_texts(
  p_organization_id uuid,
  p_seen_through_id uuid,
  p_seen_count integer
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_seen public.text_conversation_messages%rowtype;
  v_count bigint;
begin
  if p_seen_through_id is null or p_seen_count is null then
    return 'invalid';
  end if;
  select m.* into v_seen
  from public.text_conversation_messages m
  where m.id = p_seen_through_id
    and m.organization_id = p_organization_id
    and m.direction = 'in';
  if not found then
    return 'invalid';
  end if;

  select count(*) into v_count
  from public.text_conversation_messages m
  where m.conversation_id = v_seen.conversation_id
    and m.direction = 'in'
    and (m.created_at, m.id) <= (v_seen.created_at, v_seen.id);
  return case when v_count = p_seen_count then 'current' else 'changed' end;
end;
$$;

create or replace function public.desk_start_conversation_reply(
  p_organization_id uuid,
  p_request_id uuid,
  p_body text,
  p_author_id uuid,
  p_at timestamptz,
  p_expected_to text,
  p_from_number text,
  p_seen_through_id uuid,
  p_seen_count integer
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
  v_to text;
  v_seen_at timestamptz;
  v_claim record;
begin
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  select m.from_number into v_to
  from public.text_conversation_messages m
  where m.organization_id = p_organization_id
    and m.direction = 'in'
    and m.from_number is not null
  order by m.created_at desc, m.id desc
  limit 1;

  -- A repeated requestId, no number at all and a changed number keep
  -- their own answers.
  if v_to is not null
    and (p_expected_to is null or p_expected_to = v_to)
    and not exists (
      select 1 from public.text_conversation_messages m where m.request_id = p_request_id
    )
    and public.desk_check_seen_texts(p_organization_id, p_seen_through_id, p_seen_count) <> 'current'
  then
    return query select 'stale_view'::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;

  select * into v_claim
  from public.desk_start_conversation_reply(
    p_organization_id, p_request_id, p_body, p_author_id, p_at, p_expected_to, p_from_number
  );

  if v_claim.out_status = 'claimed' then
    select m.created_at into v_seen_at
    from public.text_conversation_messages m
    where m.id = p_seen_through_id;

    -- Same transaction as the claim: finish and Try again read this list.
    update public.text_conversation_messages r
    set answers_pending_ids = array(
      select m.id from public.text_conversation_messages m
      where m.id = any (r.answers_pending_ids)
        and (m.created_at, m.id) <= (v_seen_at, p_seen_through_id)
      order by m.created_at, m.id
    )
    where r.id = v_claim.out_conversation_message_id;
  end if;

  return query select v_claim.out_status, v_claim.out_conversation_message_id, v_claim.out_to_number,
    v_claim.out_provider_message_id, v_claim.out_send_state;
end;
$$;

create or replace function public.desk_archive_pending_group(
  p_organization_id uuid,
  p_pending_group_id uuid,
  p_seen_through_id uuid,
  p_seen_count integer
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_check text;
  v_seen_at timestamptz;
  v_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  if not exists (
    select 1 from public.text_conversation_messages m
    where m.organization_id = p_organization_id and m.pending_group_id = p_pending_group_id
  ) then
    return 'not_found';
  end if;

  v_check := public.desk_check_seen_texts(p_organization_id, p_seen_through_id, p_seen_count);
  if v_check = 'invalid' then
    return 'stale_view';
  end if;
  select m.created_at into v_seen_at
  from public.text_conversation_messages m
  where m.id = p_seen_through_id;

  if v_check = 'changed' then
    if exists (
      select 1 from public.text_conversation_messages m
      where m.organization_id = p_organization_id
        and m.pending_group_id = p_pending_group_id
        and m.pending_state = 'pending'
        and (m.created_at, m.id) <= (v_seen_at, p_seen_through_id)
    ) then
      return 'stale_view';
    end if;
    return 'already_handled';
  end if;

  update public.text_conversation_messages m
  set pending_state = 'archived'
  where m.organization_id = p_organization_id
    and m.pending_group_id = p_pending_group_id
    and m.pending_state = 'pending'
    and (m.created_at, m.id) <= (v_seen_at, p_seen_through_id);
  get diagnostics v_count = row_count;
  return case when v_count > 0 then 'archived' else 'already_handled' end;
end;
$$;

create or replace function public.desk_convert_pending_texts(
  p_organization_id uuid,
  p_pending_group_id uuid,
  p_title text,
  p_at timestamptz,
  p_seen_through_id uuid,
  p_seen_count integer
)
returns table (out_status text, out_ticket_id uuid, out_ticket jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_check text;
  v_seen_at timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  if exists (
    select 1 from public.text_conversation_messages m
    where m.organization_id = p_organization_id
      and m.pending_group_id = p_pending_group_id
      and m.direction = 'in'
  ) then
    v_check := public.desk_check_seen_texts(p_organization_id, p_seen_through_id, p_seen_count);
    select m.created_at into v_seen_at
    from public.text_conversation_messages m
    where m.id = p_seen_through_id and m.organization_id = p_organization_id;
    if v_check = 'invalid' or exists (
      select 1 from public.text_conversation_messages m
      where m.organization_id = p_organization_id
        and m.pending_group_id = p_pending_group_id
        and m.direction = 'in'
        and m.ticket_id is null
        and m.pending_state in ('pending', 'answered', 'archived')
        and (v_check = 'changed' or (m.created_at, m.id) > (v_seen_at, p_seen_through_id))
    ) then
      return query select 'stale_view'::text, null::uuid, null::jsonb;
      return;
    end if;
  end if;

  return query select * from public.desk_convert_pending_texts(p_organization_id, p_pending_group_id, p_title, p_at);
end;
$$;

create or replace function public.desk_attach_pending_texts(
  p_organization_id uuid,
  p_pending_group_id uuid,
  p_ticket_id uuid,
  p_at timestamptz,
  p_seen_through_id uuid,
  p_seen_count integer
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
  v_check text;
  v_seen_at timestamptz;
begin
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  if exists (
    select 1 from public.text_conversation_messages m
    where m.organization_id = p_organization_id
      and m.pending_group_id = p_pending_group_id
      and m.direction = 'in'
  ) then
    v_check := public.desk_check_seen_texts(p_organization_id, p_seen_through_id, p_seen_count);
    select m.created_at into v_seen_at
    from public.text_conversation_messages m
    where m.id = p_seen_through_id and m.organization_id = p_organization_id;
    if v_check = 'invalid' or exists (
      select 1 from public.text_conversation_messages m
      where m.organization_id = p_organization_id
        and m.pending_group_id = p_pending_group_id
        and m.direction = 'in'
        and m.ticket_id is null
        and m.pending_state in ('pending', 'answered', 'archived')
        and (v_check = 'changed' or (m.created_at, m.id) > (v_seen_at, p_seen_through_id))
    ) then
      return query select 'stale_view'::text, null::uuid, null::jsonb, null::public.ticket_status;
      return;
    end if;
  end if;

  return query select * from public.desk_attach_pending_texts(p_organization_id, p_pending_group_id, p_ticket_id, p_at);
end;
$$;

revoke execute on function public.desk_check_seen_texts(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.desk_check_seen_texts(uuid, uuid, integer) to service_role;
revoke execute on function public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz, text, text, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz, text, text, uuid, integer)
  to service_role;
revoke execute on function public.desk_archive_pending_group(uuid, uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.desk_archive_pending_group(uuid, uuid, uuid, integer) to service_role;
revoke execute on function public.desk_convert_pending_texts(uuid, uuid, text, timestamptz, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.desk_convert_pending_texts(uuid, uuid, text, timestamptz, uuid, integer)
  to service_role;
revoke execute on function public.desk_attach_pending_texts(uuid, uuid, uuid, timestamptz, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.desk_attach_pending_texts(uuid, uuid, uuid, timestamptz, uuid, integer)
  to service_role;
