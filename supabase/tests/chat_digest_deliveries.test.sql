-- Database tests for ended chat conversations and digest delivery
-- (20270102195100_chat_digest_deliveries.sql). Run with
-- supabase/tests/run-ticket-desk-tests.sh. Any failed assert aborts with a
-- non-zero exit. Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

-- 1. Service role only, and no backfill.
do $$
declare
  v_role text;
  v_fn text;
begin
  assert (select relrowsecurity from pg_class where oid = 'public.chat_digest_deliveries'::regclass),
    'access: RLS on';
  assert (select count(*) from public.chat_digest_deliveries) = 0, 'no backfill';
  foreach v_role in array array['anon', 'authenticated'] loop
    assert not has_table_privilege(v_role, 'public.chat_digest_deliveries', 'select, insert, update, delete'),
      'access: no table access for ' || v_role;
    for v_fn in
      select oid::regprocedure::text from pg_proc
      where pronamespace = 'public'::regnamespace
        and proname in ('chat_messages_require_active', 'chat_conversations_track_digest',
          'finalize_chat_conversation', 'claim_chat_digest', 'save_chat_digest_scoring', 'finish_chat_digest',
          'add_late_chat_email')
    loop
      assert not has_function_privilege(v_role, v_fn, 'execute'), 'access: ' || v_fn;
    end loop;
  end loop;
end $$;

-- A conversation from before the migration has no delivery row.
insert into public.chat_conversations (id, started_at)
values ('00000000-0000-0000-0000-00000000c001', '2026-06-01Z');
insert into public.chat_messages (conversation_id, role, content, created_at)
values ('00000000-0000-0000-0000-00000000c001', 'user', 'old', '2026-06-01Z');
delete from public.chat_digest_deliveries where conversation_id = '00000000-0000-0000-0000-00000000c001';

set role service_role;

do $$
declare
  t0 constant timestamptz := '2027-01-02 12:00Z';
  v_old constant uuid := '00000000-0000-0000-0000-00000000c001';
  v_id uuid;
  v_other uuid;
  v_row public.chat_digest_deliveries;
  v_out jsonb;
  v_late uuid;
  v_scoring constant jsonb := '{"summary":"s","intent":"exploring","overall_score":60,"score_tier":"medium"}';
begin
  -- 2. The sweep leaves older conversations alone.
  assert not exists (select 1 from public.claim_chat_digest(3, 600, 3600, t0)), 'history: not swept';
  assert (select status from public.chat_conversations where id = v_old) = 'active', 'history: untouched';

  -- 3. Finalizing claims once and keeps the captured email.
  insert into public.chat_conversations (started_at, visitor_email) values (t0, 'a@example.com') returning id into v_id;
  assert (select status from public.chat_digest_deliveries where conversation_id = v_id) = 'open', 'track: open';
  insert into public.chat_messages (conversation_id, role, content, created_at) values (v_id, 'user', 'hi', t0);
  v_out := public.finalize_chat_conversation(v_id, 'completed', 'Jane', 'b@example.com', 600, t0);
  assert v_out ->> 'outcome' = 'claimed' and (v_out ->> 'attempt')::int = 1, 'finalize: claimed';
  assert (select status = 'completed' and ended_at = t0 and visitor_name = 'Jane' and visitor_email = 'a@example.com'
          from public.chat_conversations where id = v_id), 'finalize: row';
  assert public.finalize_chat_conversation(v_id, 'completed', null, null, 600, t0) ->> 'outcome' = 'already_ended',
    'finalize: once';
  assert public.finalize_chat_conversation(gen_random_uuid(), 'completed', null, null, 600, t0) ->> 'outcome' = 'not_found',
    'finalize: unknown';

  -- 4. An ended conversation takes no more messages.
  begin
    insert into public.chat_messages (conversation_id, role, content) values (v_id, 'user', 'late');
    assert false, 'ended: insert refused';
  exception when sqlstate 'KC409' then null;
  end;

  -- 5. Lease, scoring, retry, fencing and the cap.
  assert not exists (select 1 from public.claim_chat_digest(3, 600, 3600, t0 + interval '1 minute')), 'claim: held';
  assert public.save_chat_digest_scoring(v_id, 1, v_scoring, t0), 'scoring: saved';
  assert not public.save_chat_digest_scoring(v_id, 1, null, t0), 'scoring: once';
  assert (select lead_score = 60 and score_tier = 'medium' and intent = 'exploring'
          from public.chat_conversations where id = v_id), 'scoring: on conversation';
  assert public.finish_chat_digest(v_id, 1, 'failed', 'timeout', 3, 600, t0) = 'pending', 'finish: pending';
  assert public.finish_chat_digest(v_id, 1, 'sent', null, 3, 600, t0) is null, 'finish: released';
  assert not exists (select 1 from public.claim_chat_digest(3, 600, 3600, t0 + interval '5 minutes')), 'retry: not due';
  select * into v_row from public.claim_chat_digest(3, 600, 3600, t0 + interval '1 day');
  assert v_row.attempts = 2 and v_row.last_error = 'timeout' and v_row.scoring = v_scoring, 'retry: state kept';
  select * into v_row from public.claim_chat_digest(3, 600, 3600, t0 + interval '1 day 11 minutes');
  assert v_row.attempts = 3, 'takeover: third attempt';
  assert public.finish_chat_digest(v_id, 2, 'sent', null, 3, 600, t0) is null, 'fence: finish';
  assert public.finish_chat_digest(v_id, 3, 'failed', 'timeout', 3, 600, t0) = 'exhausted', 'cap: exhausted';

  -- 6. An idle conversation is ended by the sweep; recent activity protects one.
  insert into public.chat_conversations (started_at, continued_from) values (t0, v_id) returning id into v_other;
  insert into public.chat_messages (conversation_id, role, content, created_at)
  values (v_other, 'user', 'hi', t0 + interval '50 minutes');
  assert not exists (select 1 from public.claim_chat_digest(3, 600, 3600, t0 + interval '80 minutes')), 'idle: recent';
  select * into v_row from public.claim_chat_digest(3, 600, 3600, t0 + interval '2 hours');
  assert v_row.conversation_id = v_other and v_row.attempts = 1, 'idle: claimed';
  assert (select status = 'completed' and ended_at = t0 + interval '2 hours'
          from public.chat_conversations where id = v_other), 'idle: ended';
  assert public.save_chat_digest_scoring(v_other, 1, 'null'::jsonb, t0), 'scoring: none';
  assert (select scoring_done and scoring is null from public.chat_digest_deliveries where conversation_id = v_other),
    'scoring: none settled';
  assert public.finish_chat_digest(v_other, 1, 'sent', null, 3, 600, t0) = 'sent', 'finish: sent';

  -- 7. Empty conversations are abandoned without a digest.
  insert into public.chat_conversations (started_at) values (t0) returning id into v_id;
  assert not exists (select 1 from public.claim_chat_digest(3, 600, 3600, t0 + interval '2 hours')), 'empty: no claim';
  assert (select status from public.chat_conversations where id = v_id) = 'abandoned', 'empty: abandoned';
  insert into public.chat_conversations (started_at) values (t0) returning id into v_id;
  assert public.finalize_chat_conversation(v_id, 'completed', null, null, 600, t0) ->> 'outcome' = 'empty', 'empty: finalize';

  -- 8. A last attempt that died is exhausted.
  insert into public.chat_conversations (started_at) values (t0) returning id into v_id;
  insert into public.chat_messages (conversation_id, role, content, created_at) values (v_id, 'user', 'hi', t0);
  perform public.finalize_chat_conversation(v_id, 'completed', null, null, 600, t0);
  assert not exists (select 1 from public.claim_chat_digest(1, 600, 3600, t0 + interval '1 day')), 'cap: dead attempt';
  assert (select status from public.chat_digest_deliveries where conversation_id = v_id) = 'exhausted', 'cap: dead exhausted';

  -- 9. The previous deploy's direct update sends its own digest.
  insert into public.chat_conversations (started_at) values (t0) returning id into v_id;
  insert into public.chat_messages (conversation_id, role, content, created_at) values (v_id, 'user', 'hi', t0);
  update public.chat_conversations set status = 'completed', ended_at = t0 where id = v_id;
  assert (select status from public.chat_digest_deliveries where conversation_id = v_id) = 'skipped', 'legacy: skipped';

  -- 10a. An email left after the end fills the gap once and requeues the digest.
  insert into public.chat_conversations (started_at, visitor_name) values (t0, 'Jane') returning id into v_late;
  insert into public.chat_messages (conversation_id, role, content, created_at) values (v_late, 'user', 'hi', t0);
  assert not exists (select 1 from public.add_late_chat_email(v_late, 'l@example.com', 86400, 600, t0)), 'late: still open';
  perform public.finalize_chat_conversation(v_late, 'completed', null, null, 600, t0);
  assert public.save_chat_digest_scoring(v_late, 1, v_scoring, t0), 'late: scored';
  assert not exists (select 1 from public.add_late_chat_email(v_late, 'l@example.com', 86400, 600, t0 + interval '2 days')),
    'late: too late';
  assert not exists (select 1 from public.add_late_chat_email(v_late, '', 86400, 600, t0)), 'late: blank';
  select * into v_row from public.add_late_chat_email(v_late, 'l@example.com', 86400, 600, t0 + interval '1 minute');
  assert v_row.status = 'pending' and v_row.attempts = 2 and v_row.late_email_base = 1 and v_row.scoring = v_scoring,
    'late: claimed';
  assert (select visitor_email = 'l@example.com' and visitor_name = 'Jane' and ended_at = t0
          from public.chat_conversations where id = v_late), 'late: recorded';
  assert public.finish_chat_digest(v_late, 1, 'sent', null, 2, 600, t0) is null, 'late: earlier attempt fenced';
  assert not exists (select 1 from public.add_late_chat_email(v_late, 'm@example.com', 86400, 600, t0)), 'late: once';
  assert public.finish_chat_digest(v_late, 2, 'failed', 'timeout', 2, 600, t0) = 'pending', 'late: fresh attempts';
  select * into v_row from public.claim_chat_digest(2, 600, 3600, t0 + interval '1 hour');
  assert v_row.conversation_id = v_late and v_row.attempts = 3, 'late: retried';
  assert public.finish_chat_digest(v_late, 3, 'failed', 'timeout', 2, 600, t0) = 'exhausted', 'late: capped';
  update public.chat_conversations set visitor_email = null where id = v_late;
  assert not exists (select 1 from public.add_late_chat_email(v_late, 'm@example.com', 86400, 600, t0)),
    'late: once even if cleared';

  assert not exists (select 1 from public.add_late_chat_email(v_id, 'l@example.com', 86400, 600, t0)), 'late: skipped';
  insert into public.chat_conversations (started_at, visitor_email) values (t0, 'a@example.com') returning id into v_late;
  insert into public.chat_messages (conversation_id, role, content, created_at) values (v_late, 'user', 'hi', t0);
  perform public.finalize_chat_conversation(v_late, 'completed', null, null, 600, t0);
  assert not exists (select 1 from public.add_late_chat_email(v_late, 'l@example.com', 86400, 600, t0)), 'late: captured';
  assert (select visitor_email from public.chat_conversations where id = v_late) = 'a@example.com', 'late: kept';
  assert public.finish_chat_digest(v_late, 1, 'sent', null, 3, 600, t0) = 'sent', 'late: untouched';
  assert not exists (select 1 from public.add_late_chat_email(v_old, 'l@example.com', 86400, 600, t0)), 'late: untracked';

  -- 10. An older conversation can still be ended explicitly.
  assert public.finalize_chat_conversation(v_old, 'completed', null, null, 600, t0) ->> 'outcome' = 'claimed',
    'history: explicit end';
  assert public.finish_chat_digest(v_old, 1, 'not_configured', null, 3, 600, t0) = 'not_configured', 'finish: not configured';
end $$;

reset role;

-- 11. Races between a message and the end of its conversation.
insert into public.chat_conversations (id, started_at) values
  ('00000000-0000-0000-0000-00000000c002', '2027-01-02 12:00Z'),
  ('00000000-0000-0000-0000-00000000c003', '2027-01-02 12:00Z'),
  ('00000000-0000-0000-0000-00000000c004', '2027-01-02 12:01Z');
create extension if not exists dblink;
select dblink_connect('chat_racer', :'race_dsn') \g /dev/null

-- The end goes first: the message waits and is refused.
begin;
select public.finalize_chat_conversation('00000000-0000-0000-0000-00000000c002', 'completed', null, null, 600, '2027-01-02 12:05Z');
select dblink_send_query('chat_racer', $q$insert into public.chat_messages (conversation_id, role, content)
  values ('00000000-0000-0000-0000-00000000c002', 'user', 'late')$q$);
select pg_sleep(0.5);
do $$ begin assert dblink_is_busy('chat_racer') = 1, 'race: message waits for the end'; end $$;
commit;
select * from dblink_get_result('chat_racer', false) as t(r text);
do $$
begin
  assert dblink_error_message('chat_racer') like '%chat conversation has ended%', 'race: message refused';
  assert not exists (select 1 from public.chat_messages where conversation_id = '00000000-0000-0000-0000-00000000c002'),
    'race: nothing stored';
end $$;
select * from dblink_get_result('chat_racer', false) as t(r text);

-- The message goes first: the end waits and counts it.
begin;
insert into public.chat_messages (conversation_id, role, content, created_at)
values ('00000000-0000-0000-0000-00000000c003', 'user', 'first', '2027-01-02 12:00Z');
select dblink_send_query('chat_racer', $q$select public.finalize_chat_conversation(
  '00000000-0000-0000-0000-00000000c003', 'completed', null, null, 600, '2027-01-02 12:05Z') ->> 'outcome'$q$);
select pg_sleep(0.5);
do $$ begin assert dblink_is_busy('chat_racer') = 1, 'race: end waits for the message'; end $$;
commit;
do $$
begin
  assert (select r from dblink_get_result('chat_racer') as t(r text)) = 'claimed', 'race: message counted';
end $$;
select * from dblink_get_result('chat_racer') as t(r text);

-- Two sweeps never claim the same digest.
insert into public.chat_messages (conversation_id, role, content, created_at)
values ('00000000-0000-0000-0000-00000000c004', 'user', 'hi', '2027-01-02 12:01Z');
begin;
select conversation_id from public.claim_chat_digest(3, 600, 3600, '2027-01-03Z');
do $$
begin
  assert (select id from dblink('chat_racer',
    $q$select conversation_id from public.claim_chat_digest(3, 600, 3600, '2027-01-03Z')$q$) as t(id uuid))
    = '00000000-0000-0000-0000-00000000c004', 'race: second sweep takes another digest';
end $$;
commit;
select dblink_disconnect('chat_racer') \g /dev/null

\o
\echo 'chat_digest_deliveries tests passed'
