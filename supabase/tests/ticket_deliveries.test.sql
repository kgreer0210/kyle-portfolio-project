-- Database tests for 20270102194030_ticket_deliveries.sql. Run with
-- supabase/tests/run-ticket-desk-tests.sh. Never run this against a real
-- project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000d1a01', 'kyle-deliveries@example.test'),
  ('00000000-0000-0000-0000-0000000d1a02', 'jane-deliveries@example.test');
insert into public.profiles (id, email, role) values
  ('00000000-0000-0000-0000-0000000d1a01', 'kyle-deliveries@example.test', 'admin'),
  ('00000000-0000-0000-0000-0000000d1a02', 'jane-deliveries@example.test', 'client');
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000d1a03', 'Sendco', 'sendco-deliveries');
insert into public.organization_members (organization_id, user_id)
values ('00000000-0000-0000-0000-0000000d1a03', '00000000-0000-0000-0000-0000000d1a02');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description, done_at) values
  ('00000000-0000-0000-0000-0000000d1a04', '00000000-0000-0000-0000-0000000d1a03', null,
    'portal', 'done', 'Form broken', 'it fails', '2027-01-01 10:00Z'),
  ('00000000-0000-0000-0000-0000000d1a05', '00000000-0000-0000-0000-0000000d1a03', null,
    'portal', 'open', 'Other', 'other', null);
insert into public.ticket_messages (id, ticket_id, organization_id, author_id, visibility, body, is_system, created_at) values
  ('00000000-0000-0000-0000-0000000d1a06', '00000000-0000-0000-0000-0000000d1a04',
    '00000000-0000-0000-0000-0000000d1a03', '00000000-0000-0000-0000-0000000d1a01', 'public', 'On it', false, '2027-01-01 09:00Z'),
  ('00000000-0000-0000-0000-0000000d1a07', '00000000-0000-0000-0000-0000000d1a04',
    '00000000-0000-0000-0000-0000000d1a03', '00000000-0000-0000-0000-0000000d1a01', 'internal', 'Note', false, '2027-01-01 09:00Z'),
  ('00000000-0000-0000-0000-0000000d1a08', '00000000-0000-0000-0000-0000000d1a04',
    '00000000-0000-0000-0000-0000000d1a03', null, 'public', 'Status changed', true, '2027-01-01 10:00Z');

do $$
declare
  f regprocedure;
begin
  assert (select relrowsecurity from pg_class where oid = 'public.ticket_deliveries'::regclass), 'RLS is on';
  assert not has_table_privilege('anon', 'public.ticket_deliveries', 'select, insert, update, delete'), 'anon has no access';
  assert not has_table_privilege('authenticated', 'public.ticket_deliveries', 'insert, update, delete'), 'no session writes';
  for f in select oid::regprocedure from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname in ('desk_record_ticket_delivery', 'desk_claim_ticket_delivery',
        'desk_finish_ticket_delivery', 'desk_list_failed_done_notices')
  loop
    assert not has_function_privilege('anon', f, 'execute'), f || ': not anon';
    assert not has_function_privilege('authenticated', f, 'execute'), f || ': not authenticated';
    assert has_function_privilege('service_role', f, 'execute'), f || ': service_role';
  end loop;
end $$;

set local role service_role;

-- Replies: recorded once, claimed once, finished only by the holder.
do $$
declare
  t uuid := '00000000-0000-0000-0000-0000000d1a04';
  other uuid := '00000000-0000-0000-0000-0000000d1a05';
  m uuid := '00000000-0000-0000-0000-0000000d1a06';
  note uuid := '00000000-0000-0000-0000-0000000d1a07';
  r record;
  again record;
begin
  begin
    perform public.desk_record_ticket_delivery(t, note, 'reply', 'failed', 'email', '{}', null, '2027-01-01 09:00Z');
    assert false, 'internal note: expected a refusal';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.desk_record_ticket_delivery(other, m, 'reply', 'failed', 'email', '{}', null, '2027-01-01 09:00Z');
    assert false, 'another Ticket''s message: expected a refusal';
  exception when invalid_parameter_value then null;
  end;

  perform public.desk_record_ticket_delivery(t, m, 'reply', 'failed', 'email', '{portal}', null, '2027-01-01 09:00Z');
  perform public.desk_record_ticket_delivery(t, m, 'reply', 'sent', null, '{}', null, '2027-01-01 09:00Z');

  select * into r from public.desk_claim_ticket_delivery(other, m, null, null, '2027-01-01 09:05Z');
  assert r.out_status = 'not_found', 'another Ticket: not_found';
  select * into r from public.desk_claim_ticket_delivery(t, note, null, null, '2027-01-01 09:05Z');
  assert r.out_status = 'not_found', 'no record: not_found';

  select * into r from public.desk_claim_ticket_delivery(t, m, null, null, '2027-01-01 09:05Z');
  assert r.out_status = 'claimed' and r.out_attempt = 2 and r.out_body = 'On it'
    and r.out_emailed_audiences = '{portal}', 'first claim';
  select * into again from public.desk_claim_ticket_delivery(t, m, null, null, '2027-01-01 09:06Z');
  assert again.out_status = 'in_flight', 'second claim: in_flight';

  select * into again from public.desk_claim_ticket_delivery(t, m, null, null, '2027-01-01 09:20Z');
  assert again.out_status = 'claimed' and again.out_attempt = 3, 'a dead claim can be taken again';
  assert not public.desk_finish_ticket_delivery(r.out_delivery_id, 2, 'failed', 'email', '{}', '2027-01-01 09:21Z'),
    'the old holder is fenced out';
  assert public.desk_finish_ticket_delivery(r.out_delivery_id, 3, 'sent', null, '{portal,direct}', '2027-01-01 09:21Z'),
    'the holder finishes';
  select * into r from public.desk_claim_ticket_delivery(t, m, null, null, '2027-01-01 09:30Z');
  assert r.out_status = 'not_retryable', 'sent: not_retryable';
end $$;

-- Done notices: bounded, never uncertain, only in the same Done.
do $$
declare
  t uuid := '00000000-0000-0000-0000-0000000d1a04';
  note uuid := '00000000-0000-0000-0000-0000000d1a08';
  id1 uuid;
  id2 uuid;
  r record;
begin
  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-01 10:00Z', '2027-01-01 10:00Z');
  select d.id into id1 from public.ticket_deliveries d where d.message_id = note;
  assert id1 is not null, 'linked to its status note';
  select * into r from public.desk_claim_ticket_delivery(t, note, null, null, '2027-01-02 10:00Z');
  assert r.out_status = 'not_found', 'no manual retry of a Done notice';

  assert not exists (select 1 from public.desk_list_failed_done_notices('2026-12-25', '2027-01-01 09:00Z', 3, 20)),
    'too recent to list';
  assert (select count(*) from public.desk_list_failed_done_notices('2026-12-25', '2027-01-02', 3, 20)) = 1, 'listed';

  select * into r from public.desk_claim_ticket_delivery(t, null, id1, 3, '2027-01-02 10:00Z');
  assert r.out_status = 'claimed' and r.out_done_at = '2027-01-01 10:00Z', 'claimed';
  select * into r from public.desk_claim_ticket_delivery(t, null, id1, 3, '2027-01-03 10:00Z');
  assert r.out_status = 'in_flight', 'a dead Done claim is never retaken';
  perform public.desk_finish_ticket_delivery(id1, 2, 'failed', 'email', '{}', '2027-01-02 10:00Z');
  perform public.desk_claim_ticket_delivery(t, null, id1, 3, '2027-01-03 10:00Z');
  perform public.desk_finish_ticket_delivery(id1, 3, 'failed', 'email', '{}', '2027-01-03 10:00Z');
  select * into r from public.desk_claim_ticket_delivery(t, null, id1, 3, '2027-01-04 10:00Z');
  assert r.out_status = 'not_retryable', 'bounded';
  assert not exists (select 1 from public.desk_list_failed_done_notices('2026-12-25', '2027-01-05', 3, 20)),
    'exhausted: not listed';

  update public.tickets set done_at = '2027-01-04 10:00Z' where id = t;
  select * into r from public.desk_claim_ticket_delivery(t, null, id1, 9, '2027-01-05 10:00Z');
  assert r.out_status = 'not_retryable', 'a later Done: not_retryable';
  assert (select status from public.ticket_deliveries where id = id1) = 'cancelled', 'cancelled';

  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-04 10:00Z', '2027-01-04 10:00Z');
  select d.id into id2 from public.ticket_deliveries d where d.done_at = '2027-01-04 10:00Z';
  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-02 10:00Z', '2027-01-04 10:01Z');
  assert (select status from public.ticket_deliveries where done_at = '2027-01-02 10:00Z') = 'cancelled', 'late older notice';
  assert (select status from public.ticket_deliveries where id = id2) = 'failed', 'newer notice kept';

  update public.tickets set status = 'open', done_at = null where id = t;
  select * into r from public.desk_claim_ticket_delivery(t, null, id2, 4, '2027-01-05 10:00Z');
  assert r.out_status = 'not_retryable', 'reopened: not_retryable';

  update public.tickets set status = 'done', done_at = '2027-01-06 10:00Z' where id = t;
  perform public.desk_record_ticket_delivery(t, null, 'done', 'uncertain', 'email', '{}', '2027-01-06 10:00Z', '2027-01-06 10:00Z');
  select d.id into id2 from public.ticket_deliveries d where d.done_at = '2027-01-06 10:00Z';
  select * into r from public.desk_claim_ticket_delivery(t, null, id2, 4, '2027-01-07 10:00Z');
  assert r.out_status = 'not_retryable', 'uncertain: not_retryable';
end $$;

reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000d1a02","role":"authenticated"}';
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000d1a02';
do $$
begin
  assert exists (select 1 from public.ticket_messages where id = '00000000-0000-0000-0000-0000000d1a06'), 'member sees the reply';
  assert not exists (select 1 from public.ticket_deliveries), 'member sees no delivery';
end $$;
set local request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000d1a01","role":"authenticated"}';
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000d1a01';
do $$
begin
  assert (select count(*) from public.ticket_deliveries) = 5, 'admin sees deliveries';
end $$;

reset role;
rollback;

\o
\echo 'ticket_deliveries tests passed'
