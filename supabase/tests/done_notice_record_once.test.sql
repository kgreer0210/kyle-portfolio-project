-- Database tests for 20270102194080_done_notice_record_once.sql: recording
-- the same Done notice again changes nothing. Run with
-- supabase/tests/run-ticket-desk-tests.sh. Never run this against a real
-- project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

begin;

insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000d2a01', 'Againco', 'againco-deliveries');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description, done_at) values
  ('00000000-0000-0000-0000-0000000d2a02', '00000000-0000-0000-0000-0000000d2a01', null,
    'portal', 'done', 'Form broken', 'it fails', '2027-01-01 10:00Z');
insert into public.ticket_messages (id, ticket_id, organization_id, author_id, visibility, body, is_system, created_at) values
  ('00000000-0000-0000-0000-0000000d2a03', '00000000-0000-0000-0000-0000000d2a02',
    '00000000-0000-0000-0000-0000000d2a01', null, 'public', 'Status changed', true, '2027-01-01 10:00Z'),
  ('00000000-0000-0000-0000-0000000d2a04', '00000000-0000-0000-0000-0000000d2a02',
    '00000000-0000-0000-0000-0000000d2a01', null, 'public', 'Status changed', true, '2027-01-02 10:00Z'),
  ('00000000-0000-0000-0000-0000000d2a05', '00000000-0000-0000-0000-0000000d2a02',
    '00000000-0000-0000-0000-0000000d2a01', null, 'public', 'Status changed', true, '2027-01-04 10:00Z');

set local role service_role;

do $$
declare
  t uuid := '00000000-0000-0000-0000-0000000d2a02';
  n1 uuid := '00000000-0000-0000-0000-0000000d2a03';
  n2 uuid := '00000000-0000-0000-0000-0000000d2a04';
  n4 uuid := '00000000-0000-0000-0000-0000000d2a05';
begin
  -- With its status note.
  perform public.desk_record_ticket_delivery(t, n1, 'done', 'failed', 'email', '{}', '2027-01-01 10:00Z', '2027-01-01 10:00Z');
  perform public.desk_record_ticket_delivery(t, n1, 'done', 'failed', 'email', '{}', '2027-01-01 10:00Z', '2027-01-01 10:01Z');
  assert (select array_agg(status) from public.ticket_deliveries where ticket_id = t) = '{failed}',
    'a repeated record keeps the failed notice';
  assert (select count(*) from public.desk_list_failed_done_notices('2026-12-25', '2027-01-02', 4, 20)
    where out_ticket_id = t) = 1, 'the sweep still lists it';

  -- Without its note's ID (the Notion sync), the note found by its time.
  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-02 10:00Z', '2027-01-02 10:00Z');
  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-02 10:00Z', '2027-01-02 10:01Z');
  assert (select array_agg(status order by done_at) from public.ticket_deliveries where ticket_id = t) = '{cancelled,failed}',
    'a repeat without the note ID keeps one failed notice';
  assert (select message_id from public.ticket_deliveries where ticket_id = t and done_at = '2027-01-02 10:00Z') = n2,
    'still linked to its note';

  -- A late repeat of the older notice leaves the newer one alone.
  perform public.desk_record_ticket_delivery(t, n1, 'done', 'failed', 'email', '{}', '2027-01-01 10:00Z', '2027-01-02 10:02Z');
  assert (select array_agg(status order by done_at) from public.ticket_deliveries where ticket_id = t) = '{cancelled,failed}',
    'a late repeat of an older notice changes nothing';

  -- No note at all.
  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-03 10:00Z', '2027-01-03 10:00Z');
  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-03 10:00Z', '2027-01-03 10:01Z');
  assert (select array_agg(status order by done_at) from public.ticket_deliveries where ticket_id = t)
    = '{cancelled,cancelled,failed}', 'a repeat with no note keeps one failed notice';

  -- An older notice first recorded after a newer one, then repeated.
  perform public.desk_record_ticket_delivery(t, n4, 'done', 'failed', 'email', '{}', '2027-01-04 10:00Z', '2027-01-04 10:00Z');
  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-03 12:00Z', '2027-01-04 10:01Z');
  perform public.desk_record_ticket_delivery(t, null, 'done', 'failed', 'email', '{}', '2027-01-03 12:00Z', '2027-01-04 10:02Z');
  assert (select array_agg(status order by done_at) from public.ticket_deliveries where ticket_id = t)
    = '{cancelled,cancelled,cancelled,cancelled,failed}', 'a late older notice never cancels a newer one';
end $$;

reset role;
rollback;

\o
\echo 'done_notice_record_once tests passed'
