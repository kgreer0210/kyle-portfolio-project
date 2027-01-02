-- Ended chat conversations take no more messages, and each digest email has
-- delivery state so /api/cron/lead-delivery can finalize idle conversations
-- and retry digests that failed.
--
-- A delivery row is added for every conversation created after this
-- migration. Nothing is backfilled, so the sweep never touches older
-- conversations. A later migration can undo this one by dropping the
-- triggers, functions, table and column added here.

-- The ended conversation this one continues, so its digest keeps the context.
alter table public.chat_conversations
  add column continued_from uuid references public.chat_conversations(id) on delete set null;
create index chat_conversations_continued_from_idx
  on public.chat_conversations (continued_from) where continued_from is not null;

-- The functions below run as the caller.
grant select, insert, update on table public.chat_conversations to service_role;
grant select, insert on table public.chat_messages to service_role;

create table public.chat_digest_deliveries (
  conversation_id uuid primary key references public.chat_conversations(id) on delete cascade,
  -- open: the conversation is still active. skipped: nothing to send.
  status text not null default 'open'
    check (status in ('open', 'pending', 'sent', 'not_configured', 'skipped', 'exhausted')),
  -- Also the claim token: every write below must name the current attempt.
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  lease_expires_at timestamptz,
  -- Settled once, before the first send, so every retry sends the same email
  -- under the same Resend idempotency key.
  scoring_done boolean not null default false,
  scoring jsonb,
  -- Set once, when an email arrives after the end and the digest is queued
  -- again: the attempts used before that. `attempts` keeps counting up, so
  -- an earlier claim stays fenced, and the cap counts from here.
  late_email_base integer check (late_email_base >= 0),
  last_error text check (char_length(last_error) <= 64),
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index chat_digest_deliveries_work_idx
  on public.chat_digest_deliveries (status, next_attempt_at)
  where status in ('open', 'pending');

-- Service role only: no policy and no grant for browser roles.
alter table public.chat_digest_deliveries enable row level security;
revoke all on table public.chat_digest_deliveries from public, anon, authenticated;
grant select, insert, update on table public.chat_digest_deliveries to service_role;

-- The share lock conflicts with the update that ends the conversation: either
-- the message is committed before the end and is in the digest, or it waits
-- and is refused. The foreign key's key-share lock alone would not conflict.
create function public.chat_messages_require_active()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_status text;
  v_ended_at timestamptz;
begin
  select c.status, c.ended_at into v_status, v_ended_at
  from public.chat_conversations c
  where c.id = new.conversation_id
  for share;
  if found and (v_status <> 'active' or v_ended_at is not null) then
    raise exception 'chat conversation has ended' using errcode = 'KC409';
  end if;
  return new;
end;
$$;

create trigger chat_messages_require_active
before insert on public.chat_messages
for each row execute function public.chat_messages_require_active();

-- Tracks each new conversation. A conversation ended outside
-- finalize_chat_conversation (by the previous deploy, which sends its own
-- digest) is skipped so it is never sent twice.
create function public.chat_conversations_track_digest()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.status = 'active' and new.ended_at is null then
      insert into public.chat_digest_deliveries (conversation_id) values (new.id);
    end if;
  elsif new.status <> 'active' or new.ended_at is not null then
    update public.chat_digest_deliveries d
    set status = 'skipped', updated_at = now()
    where d.conversation_id = new.id and d.status = 'open';
  end if;
  return null;
end;
$$;

create trigger chat_conversations_track_digest
after insert or update of status, ended_at on public.chat_conversations
for each row execute function public.chat_conversations_track_digest();

-- Ends a conversation and claims its first digest attempt in one transaction.
-- outcome: claimed (with attempt), empty, already_ended or not_found.
create function public.finalize_chat_conversation(
  p_conversation_id uuid,
  p_status text,
  p_visitor_name text,
  p_visitor_email text,
  p_lease_seconds integer,
  p_now timestamptz
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_conv public.chat_conversations;
  v_has_user boolean;
begin
  if p_status is null or p_status not in ('completed', 'abandoned')
     or p_lease_seconds is null or p_lease_seconds < 1 or p_now is null then
    raise exception 'invalid finalize arguments' using errcode = '22023';
  end if;

  select * into v_conv from public.chat_conversations c
  where c.id = p_conversation_id for update;
  if not found then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  if v_conv.status <> 'active' or v_conv.ended_at is not null then
    return jsonb_build_object('outcome', 'already_ended');
  end if;

  -- Read after the lock, so a message that won the race is counted.
  v_has_user := exists (
    select 1 from public.chat_messages m
    where m.conversation_id = p_conversation_id and m.role = 'user'
  );

  insert into public.chat_digest_deliveries as d
    (conversation_id, status, attempts, next_attempt_at, lease_expires_at, created_at, updated_at)
  values (
    p_conversation_id,
    case when v_has_user then 'pending' else 'skipped' end,
    case when v_has_user then 1 else 0 end,
    p_now,
    case when v_has_user then p_now + make_interval(secs => p_lease_seconds) end,
    p_now, p_now
  )
  on conflict (conversation_id) do update
  set status = excluded.status, attempts = excluded.attempts,
      next_attempt_at = excluded.next_attempt_at,
      lease_expires_at = excluded.lease_expires_at, updated_at = p_now;

  -- An email captured during the chat wins over the form's.
  update public.chat_conversations c
  set status = case when v_has_user then p_status else 'abandoned' end,
      ended_at = p_now,
      visitor_name = coalesce(nullif(p_visitor_name, ''), c.visitor_name),
      visitor_email = coalesce(nullif(c.visitor_email, ''), nullif(p_visitor_email, ''))
  where c.id = p_conversation_id;

  if not v_has_user then
    return jsonb_build_object('outcome', 'empty');
  end if;
  return jsonb_build_object('outcome', 'claimed', 'attempt', 1);
end;
$$;

-- Claims one digest for the sweep: a due retry first, otherwise a tracked
-- conversation with no activity for p_idle_seconds, which it ends. Returns no
-- row when nothing is claimable.
create function public.claim_chat_digest(
  p_max_attempts integer,
  p_lease_seconds integer,
  p_idle_seconds integer,
  p_now timestamptz
)
returns setof public.chat_digest_deliveries
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_id uuid;
  v_cutoff timestamptz;
  v_outcome jsonb;
begin
  if p_max_attempts is null or p_max_attempts < 1
     or p_lease_seconds is null or p_lease_seconds < 1
     or p_idle_seconds is null or p_idle_seconds < 1 or p_now is null then
    raise exception 'invalid claim arguments' using errcode = '22023';
  end if;
  v_cutoff := p_now - make_interval(secs => p_idle_seconds);

  update public.chat_digest_deliveries d
  set status = 'exhausted', lease_expires_at = null, updated_at = p_now
  where d.conversation_id in (
    select e.conversation_id from public.chat_digest_deliveries e
    where e.status = 'pending'
      and e.attempts - coalesce(e.late_email_base, 0) >= p_max_attempts
      and (e.lease_expires_at is null or e.lease_expires_at <= p_now)
    for update skip locked
  );

  select e.conversation_id into v_id from public.chat_digest_deliveries e
  where e.status = 'pending'
    and e.attempts - coalesce(e.late_email_base, 0) < p_max_attempts
    and e.next_attempt_at <= p_now
    and (e.lease_expires_at is null or e.lease_expires_at <= p_now)
  order by e.next_attempt_at, e.conversation_id
  limit 1
  for update skip locked;

  if v_id is not null then
    return query
    update public.chat_digest_deliveries d
    set attempts = d.attempts + 1,
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds),
        updated_at = p_now
    where d.conversation_id = v_id
    returning d.*;
    return;
  end if;

  -- Bounded: empty conversations are closed here without returning a row.
  for v_id in
    select c.id
    from public.chat_digest_deliveries d
    join public.chat_conversations c on c.id = d.conversation_id
    where d.status = 'open'
      and c.status = 'active' and c.ended_at is null
      and c.started_at <= v_cutoff
      and not exists (
        select 1 from public.chat_messages m
        where m.conversation_id = c.id and m.created_at > v_cutoff
      )
    order by c.started_at, c.id
    limit 25
    for update of c skip locked
  loop
    -- Checked again under the lock: a message may have just arrived.
    continue when exists (
      select 1 from public.chat_messages m
      where m.conversation_id = v_id and m.created_at > v_cutoff
    );
    v_outcome := public.finalize_chat_conversation(v_id, 'completed', null, null, p_lease_seconds, p_now);
    if v_outcome ->> 'outcome' = 'claimed' then
      return query
      select d.* from public.chat_digest_deliveries d where d.conversation_id = v_id;
      return;
    end if;
  end loop;
end;
$$;

-- Settles the scoring once, on the delivery and the conversation. False when
-- the claim was lost.
create function public.save_chat_digest_scoring(
  p_conversation_id uuid,
  p_attempt integer,
  p_scoring jsonb,
  p_now timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_scoring jsonb := nullif(p_scoring, 'null'::jsonb);
begin
  update public.chat_digest_deliveries d
  set scoring_done = true, scoring = v_scoring, updated_at = p_now
  where d.conversation_id = p_conversation_id
    and d.attempts = p_attempt
    and d.status = 'pending'
    and d.lease_expires_at is not null
    and not d.scoring_done;
  if not found then
    return false;
  end if;

  if v_scoring is not null then
    update public.chat_conversations c
    set summary = v_scoring ->> 'summary',
        intent = v_scoring ->> 'intent',
        lead_score = (v_scoring ->> 'overall_score')::integer,
        score_tier = v_scoring ->> 'score_tier'
    where c.id = p_conversation_id;
  end if;
  return true;
end;
$$;

-- Records the result and releases the claim. Returns the new status, or null
-- when the claim was lost.
create function public.finish_chat_digest(
  p_conversation_id uuid,
  p_attempt integer,
  p_result text,
  p_error text,
  p_max_attempts integer,
  p_retry_seconds integer,
  p_now timestamptz
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_status text;
begin
  if p_result is null or p_result not in ('sent', 'failed', 'not_configured') then
    raise exception 'invalid digest result' using errcode = '22023';
  end if;

  update public.chat_digest_deliveries d
  set status = case
        when p_result <> 'failed' then p_result
        when d.attempts - coalesce(d.late_email_base, 0) >= p_max_attempts then 'exhausted'
        else 'pending'
      end,
      last_error = case when p_result = 'failed' then left(p_error, 64) end,
      sent_at = case when p_result = 'sent' then p_now end,
      lease_expires_at = null,
      next_attempt_at = p_now + make_interval(secs => p_retry_seconds),
      updated_at = p_now
  where d.conversation_id = p_conversation_id
    and d.attempts = p_attempt
    and d.status = 'pending'
    and d.lease_expires_at is not null
  returning d.status into v_status;
  return v_status;
end;
$$;

-- Records an email the visitor left after the conversation ended (the sweep
-- ended it while the tab stayed open) and claims a first attempt at sending
-- the digest again. Once per conversation, only when no email was captured,
-- only for a tracked digest, and only within p_window_seconds of the end.
-- Returns no row otherwise. An attempt still in flight loses its claim.
create function public.add_late_chat_email(
  p_conversation_id uuid,
  p_visitor_email text,
  p_window_seconds integer,
  p_lease_seconds integer,
  p_now timestamptz
)
returns setof public.chat_digest_deliveries
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_digest public.chat_digest_deliveries;
begin
  if p_window_seconds is null or p_window_seconds < 1
     or p_lease_seconds is null or p_lease_seconds < 1 or p_now is null then
    raise exception 'invalid late email arguments' using errcode = '22023';
  end if;
  if nullif(p_visitor_email, '') is null then
    return;
  end if;

  -- The delivery before the conversation, the order save_chat_digest_scoring
  -- locks them in.
  select * into v_digest from public.chat_digest_deliveries d
  where d.conversation_id = p_conversation_id for update;
  if not found or v_digest.status in ('open', 'skipped')
     or v_digest.late_email_base is not null then
    return;
  end if;

  update public.chat_conversations c
  set visitor_email = p_visitor_email
  where c.id = p_conversation_id
    and nullif(c.visitor_email, '') is null
    and c.ended_at > p_now - make_interval(secs => p_window_seconds);
  if not found then
    return;
  end if;

  return query
  update public.chat_digest_deliveries d
  set late_email_base = d.attempts,
      attempts = d.attempts + 1,
      status = 'pending',
      last_error = null,
      sent_at = null,
      next_attempt_at = p_now,
      lease_expires_at = p_now + make_interval(secs => p_lease_seconds),
      updated_at = p_now
  where d.conversation_id = p_conversation_id
  returning d.*;
end;
$$;

revoke all on function public.chat_messages_require_active() from public, anon, authenticated;
revoke all on function public.chat_conversations_track_digest() from public, anon, authenticated;
revoke all on function public.finalize_chat_conversation(uuid, text, text, text, integer, timestamptz)
  from public, anon, authenticated;
revoke all on function public.claim_chat_digest(integer, integer, integer, timestamptz)
  from public, anon, authenticated;
revoke all on function public.save_chat_digest_scoring(uuid, integer, jsonb, timestamptz)
  from public, anon, authenticated;
revoke all on function public.add_late_chat_email(uuid, text, integer, integer, timestamptz)
  from public, anon, authenticated;
revoke all on function public.finish_chat_digest(uuid, integer, text, text, integer, integer, timestamptz)
  from public, anon, authenticated;

grant execute on function public.finalize_chat_conversation(uuid, text, text, text, integer, timestamptz)
  to service_role;
grant execute on function public.claim_chat_digest(integer, integer, integer, timestamptz)
  to service_role;
grant execute on function public.save_chat_digest_scoring(uuid, integer, jsonb, timestamptz)
  to service_role;
grant execute on function public.finish_chat_digest(uuid, integer, text, text, integer, integer, timestamptz)
  to service_role;
grant execute on function public.add_late_chat_email(uuid, text, integer, integer, timestamptz)
  to service_role;
