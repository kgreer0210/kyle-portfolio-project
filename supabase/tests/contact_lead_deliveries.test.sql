-- Database tests for contact lead delivery state
-- (20270102195000_contact_lead_deliveries.sql). Run with
-- supabase/tests/run-ticket-desk-tests.sh. Any failed assert aborts with a
-- non-zero exit. Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

-- 1. Service role only.
do $$
declare
  v_role text;
  v_fn text;
begin
  assert (select relrowsecurity from pg_class where oid = 'public.contact_lead_deliveries'::regclass),
    'access: RLS on';
  assert (select count(*) from public.contact_lead_deliveries) = 0, 'no backfill';
  foreach v_role in array array['anon', 'authenticated'] loop
    assert not has_table_privilege(v_role, 'public.contact_lead_deliveries', 'select, insert, update, delete'),
      'access: no table access for ' || v_role;
    for v_fn in
      select oid::regprocedure::text from pg_proc
      where pronamespace = 'public'::regnamespace and proname like '%contact_lead_%'
    loop
      assert not has_function_privilege(v_role, v_fn, 'execute'), 'access: ' || v_fn;
    end loop;
  end loop;
  assert has_table_privilege('service_role', 'public.contact_lead_deliveries', 'insert'),
    'access: service role inserts';
end $$;

set role service_role;

do $$
declare
  v_id uuid;
  v_row public.contact_lead_deliveries;
  t0 constant timestamptz := '2027-01-02 12:00Z';
begin
  insert into public.contact_lead_deliveries (lead_id, next_attempt_at)
  values ('lead-1', t0) returning id into v_id;

  begin
    insert into public.contact_lead_deliveries (lead_id) values ('lead-1');
    assert false, 'one delivery per lead';
  exception when unique_violation then null;
  end;

  -- 2. A claim is exclusive while its lease runs.
  select * into v_row from public.claim_contact_lead_delivery(v_id, 3, 600, t0);
  assert v_row.attempts = 1 and v_row.lease_expires_at = t0 + interval '10 minutes', 'claim: leased';
  assert not exists (select 1 from public.claim_contact_lead_delivery(v_id, 3, 600, t0 + interval '1 minute')),
    'claim: held by id';
  assert not exists (select 1 from public.claim_contact_lead_delivery(null, 3, 600, t0 + interval '1 minute')),
    'claim: held in sweep';

  -- 3. Qualification settles once; a final channel stays final.
  assert public.save_contact_lead_qualification(v_id, 1, '{"score_tier":"high"}', t0), 'qualify: saved';
  assert not public.save_contact_lead_qualification(v_id, 1, null, t0), 'qualify: once';
  assert public.record_contact_lead_channel(v_id, 1, 'email', 'sent', null, t0), 'email: sent';
  assert not public.record_contact_lead_channel(v_id, 1, 'email', 'failed', 'timeout', t0), 'email: final';
  assert public.record_contact_lead_channel(v_id, 1, 'discord', 'failed', 'http_503', t0), 'discord: failed';
  begin
    perform public.record_contact_lead_channel(v_id, 1, 'sms', 'sent', null, t0);
    assert false, 'unknown channel';
  exception when raise_exception then null;
  end;

  -- 4. A failure waits for its retry time.
  assert public.finish_contact_lead_delivery(v_id, 1, 3, 600, t0) = 'pending', 'finish: pending';
  assert public.finish_contact_lead_delivery(v_id, 1, 3, 600, t0) is null, 'finish: released';
  assert not exists (select 1 from public.claim_contact_lead_delivery(null, 3, 600, t0 + interval '5 minutes')),
    'retry: not due';
  select * into v_row from public.claim_contact_lead_delivery(null, 3, 600, t0 + interval '1 day');
  assert v_row.attempts = 2 and v_row.email_status = 'sent' and v_row.email_sent_at = t0
    and v_row.discord_error = 'http_503' and v_row.qualification ->> 'score_tier' = 'high',
    'retry: state kept';

  -- 5. An expired lease is taken over and the old worker is fenced out.
  select * into v_row from public.claim_contact_lead_delivery(null, 3, 600, t0 + interval '1 day 11 minutes');
  assert v_row.attempts = 3, 'takeover: third attempt';
  assert not public.record_contact_lead_channel(v_id, 2, 'discord', 'sent', null, t0), 'fence: record';
  assert public.finish_contact_lead_delivery(v_id, 2, 3, 600, t0) is null, 'fence: finish';

  -- 6. The cap ends retries, whether the last attempt finished or died.
  assert public.finish_contact_lead_delivery(v_id, 3, 3, 600, t0 + interval '2 days') = 'exhausted',
    'cap: exhausted';
  assert not exists (select 1 from public.claim_contact_lead_delivery(null, 3, 600, t0 + interval '9 days')),
    'cap: no more claims';

  insert into public.contact_lead_deliveries (lead_id, next_attempt_at)
  values ('lead-2', t0) returning id into v_id;
  perform public.claim_contact_lead_delivery(v_id, 1, 600, t0);
  assert not exists (select 1 from public.claim_contact_lead_delivery(null, 1, 600, t0 + interval '1 day')),
    'cap: dead last attempt';
  assert (select status from public.contact_lead_deliveries where id = v_id) = 'exhausted',
    'cap: dead attempt exhausted';

  -- 7. Sent plus not configured is done; a JSON null qualification is SQL null.
  insert into public.contact_lead_deliveries (lead_id, next_attempt_at)
  values ('lead-3', t0) returning id into v_id;
  perform public.claim_contact_lead_delivery(v_id, 3, 600, t0);
  assert public.save_contact_lead_qualification(v_id, 1, 'null'::jsonb, t0), 'qualify: none';
  assert (select qualification_done and qualification is null
          from public.contact_lead_deliveries where id = v_id), 'qualify: none settled';
  perform public.record_contact_lead_channel(v_id, 1, 'email', 'sent', null, t0);
  perform public.record_contact_lead_channel(v_id, 1, 'discord', 'not_configured', null, t0);
  assert public.finish_contact_lead_delivery(v_id, 1, 3, 600, t0) = 'done', 'finish: done';
end $$;

reset role;

-- 8. Two concurrent sweeps never claim the same delivery.
insert into public.contact_lead_deliveries (lead_id, next_attempt_at)
values ('race-1', '2027-01-02 12:00Z'), ('race-2', '2027-01-02 12:01Z');
create extension if not exists dblink;
select dblink_connect('lead_racer', :'race_dsn') \g /dev/null
begin;
select lead_id from public.claim_contact_lead_delivery(null, 3, 600, '2027-01-03Z');
do $$
begin
  assert (select lead_id from dblink('lead_racer',
    $q$select lead_id from public.claim_contact_lead_delivery(null, 3, 600, '2027-01-03Z')$q$)
    as t(lead_id text)) = 'race-2', 'race: second sweep takes another delivery';
end $$;
commit;
select dblink_disconnect('lead_racer') \g /dev/null
do $$
begin
  assert (select sum(attempts) from public.contact_lead_deliveries where lead_id like 'race-%') = 2,
    'race: one claim each';
end $$;

\o
\echo 'contact_lead_deliveries tests passed'
