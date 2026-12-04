-- Ignoring a held conversation (#180, spec #176, ADR-0003).
--
-- Kyle's IGNORE (or `#H7 IGNORE`) on a held-text alert, or the admin's
-- Ignore, marks the conversation ignored. Nothing is sent to the client.
--
-- 1. relay_replies can be rejected as 'held_settled': IGNORE on a
--    conversation already approved or answered, which is left as it is.
--    Every earlier reason stays, so older rows still pass.
-- 2. desk_ignore_held_conversation: the reply's log row (if any) and the
--    state change in one transaction keyed by the reply's MessageSid.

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
      -- No longer written (#180 settles every held reply); kept for old rows.
      'held_not_supported',
      'held_answered',
      'held_settled'
    )
  );

-- Ignore a held conversation, as one transaction. With a Relay reply
-- (p_relay_provider_message_id not null) its MessageSid is checked first:
-- when it is already logged (a retried webhook, which may now be routed to
-- a newer alert) nothing changes and the result is 'duplicate'. Otherwise
-- the reply's relay_replies row is written with its outcome. Without one it
-- is the admin's ignore (p_settled_by is the admin): no reply row.
-- The result is:
--   'ignored'               held (now ignored, at p_at) or already ignored
--                           (its first time is kept);
--   'approved' / 'answered' settled another way: unchanged (a reply is
--                           logged rejected, 'held_settled');
--   'not_found'             no such conversation (a reply is logged
--                           rejected, 'unknown_held').
-- It takes the client's intake lock (as desk_hold_client_text and
-- desk_approve_held_conversation do) before the conversation's row, so a
-- client text arriving meanwhile either joins the conversation before it
-- is ignored or, after, starts a new one: it never joins one already
-- ignored. An interrupted call leaves neither the row nor the change.
create or replace function public.desk_ignore_held_conversation(
  p_held_conversation_id uuid,
  p_relay_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_settled_by uuid,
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
  v_result text;
  v_claim_id uuid;
begin
  if p_relay_provider_message_id is not null and p_reply_text is null then
    raise exception 'a Relay ignore needs its reply text' using errcode = '22004';
  end if;

  -- organization_id never changes, so reading it unlocked is safe.
  select h.organization_id into v_organization_id
  from public.held_conversations h
  where h.id = p_held_conversation_id;
  if found then
    perform pg_advisory_xact_lock(hashtextextended('text_intake:' || v_organization_id::text, 0));
    select h.* into v_conversation
    from public.held_conversations h
    where h.id = p_held_conversation_id
    for update;
  end if;

  -- The MessageSid first: a replay must not change anything.
  if p_relay_provider_message_id is not null and exists (
    select 1 from public.relay_replies r where r.provider_message_id = p_relay_provider_message_id
  ) then
    return 'duplicate';
  end if;

  v_result := case
    when v_conversation.id is null then 'not_found'
    when v_conversation.state in ('approved', 'answered') then v_conversation.state
    else 'ignored'
  end;

  if p_relay_provider_message_id is not null then
    -- The row and its outcome; a concurrent duplicate loses here, before
    -- anything changes.
    insert into public.relay_replies
      (provider_message_id, body, received_at, outcome, reason, ticket_id, held_conversation_id)
    values (
      p_relay_provider_message_id,
      p_reply_text,
      coalesce(p_received_at, p_at),
      case when v_result = 'ignored' then 'ignored' else 'rejected' end,
      case v_result
        when 'not_found' then 'unknown_held'
        when 'approved' then 'held_settled'
        when 'answered' then 'held_settled'
      end,
      v_conversation.ticket_id,
      v_conversation.id
    )
    on conflict (provider_message_id) do nothing
    returning id into v_claim_id;
    if v_claim_id is null then
      return 'duplicate';
    end if;
  end if;

  if v_conversation.state = 'held' then
    update public.held_conversations h
    set state = 'ignored',
        ignored_at = p_at,
        settled_by = p_settled_by
    where h.id = p_held_conversation_id;
  end if;

  return v_result;
end;
$$;

revoke execute on function public.desk_ignore_held_conversation(uuid, text, text, timestamptz, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_ignore_held_conversation(uuid, text, text, timestamptz, uuid, timestamptz)
  to service_role;
