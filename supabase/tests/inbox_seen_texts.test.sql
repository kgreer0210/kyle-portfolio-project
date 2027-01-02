-- Database tests for 20270102194070_inbox_seen_texts.sql: Inbox actions
-- only touch the client texts the page showed. Run with
-- supabase/tests/run-ticket-desk-tests.sh. Never run this against a real
-- project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000f5a01', 'kyle-seen@example.test');
insert into public.profiles (id, email, role) values
  ('00000000-0000-0000-0000-0000000f5a01', 'kyle-seen@example.test', 'admin');
insert into public.organizations (id, name, slug) values
  ('00000000-0000-0000-0000-0000000f5a02', 'Seenco', 'seenco'),
  ('00000000-0000-0000-0000-0000000f5a03', 'Otherco', 'otherco-seen');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164) values
  ('00000000-0000-0000-0000-0000000f5a02', 'Jane', '+14785557001'),
  ('00000000-0000-0000-0000-0000000f5a03', 'Bob', '+14785557002');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description, last_activity_at) values
  ('00000000-0000-0000-0000-0000000f5a04', '00000000-0000-0000-0000-0000000f5a02', null,
    'portal', 'done', 'Old one', 'old', '2027-01-01 09:00Z');

do $$
declare
  f regprocedure;
begin
  foreach f in array array[
    'public.desk_check_seen_texts(uuid, uuid, integer)',
    'public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz, text, text, uuid, integer)',
    'public.desk_archive_pending_group(uuid, uuid, uuid, integer)',
    'public.desk_convert_pending_texts(uuid, uuid, text, timestamptz, uuid, integer)',
    'public.desk_attach_pending_texts(uuid, uuid, uuid, timestamptz, uuid, integer)'
  ]::regprocedure[] loop
    assert not has_function_privilege('anon', f, 'execute'), f || ' not anon';
    assert not has_function_privilege('authenticated', f, 'execute'), f || ' not authenticated';
    assert has_function_privilege('service_role', f, 'execute'), f || ' service_role';
  end loop;
end $$;

create function pg_temp.receive(p_sid text, p_at timestamptz) returns uuid
language sql as $$
  select out_conversation_message_id from public.desk_receive_client_text(
    p_sid, '+14785557001', '+14787775799', p_at, '00000000-0000-0000-0000-0000000f5a02', p_sid);
$$;
create function pg_temp.state(p_id uuid) returns text
language sql as $$ select pending_state from public.text_conversation_messages where id = p_id $$;
create function pg_temp.grp(p_id uuid) returns uuid
language sql as $$ select pending_group_id from public.text_conversation_messages where id = p_id $$;
create function pg_temp.reply(p_request uuid, p_seen uuid, p_count integer)
returns table (status text, id uuid)
language sql as $$
  select out_status, out_conversation_message_id from public.desk_start_conversation_reply(
    '00000000-0000-0000-0000-0000000f5a02', p_request, 'On it', '00000000-0000-0000-0000-0000000f5a01',
    '2027-01-02 12:00Z', '+14785557001', '+14787775799', p_seen, p_count);
$$;

set local role service_role;

do $$
declare
  kyle uuid := '00000000-0000-0000-0000-0000000f5a01';
  org uuid := '00000000-0000-0000-0000-0000000f5a02';
  other uuid := '00000000-0000-0000-0000-0000000f5a03';
  old_ticket uuid := '00000000-0000-0000-0000-0000000f5a04';
  at timestamptz := '2027-01-02 12:00Z';
  req uuid := gen_random_uuid();
  a uuid; b uuid; c uuid; d uuid; e uuid; f uuid; foreign_id uuid; sent uuid; t uuid; u uuid;
  r record;
begin
  -- No client text at all is still no_number.
  assert (select status from pg_temp.reply(gen_random_uuid(), null, null)) = 'no_number', 'no_number first';

  select out_conversation_message_id into foreign_id from public.desk_receive_client_text(
    'SMl5other', '+14785557002', '+14787775799', '2027-01-02 11:00Z', other, 'elsewhere');

  -- One microsecond apart: the comparison keeps that precision.
  a := pg_temp.receive('SMl5a', '2027-01-02 10:00:00.000001Z');
  b := pg_temp.receive('SMl5b', '2027-01-02 10:00:00.000002Z');

  -- Absent, unknown and foreign IDs are refused everywhere.
  foreach u in array array[null, gen_random_uuid(), foreign_id] loop
    assert (select status from pg_temp.reply(gen_random_uuid(), u, 1)) = 'stale_view', 'reply refuses bad ID';
    assert public.desk_archive_pending_group(org, pg_temp.grp(a), u, 1) = 'stale_view', 'dismiss refuses bad ID';
    assert (select out_status from public.desk_convert_pending_texts(org, pg_temp.grp(a), 'T', at, u, 1))
      = 'stale_view', 'convert refuses bad ID';
    assert (select out_status from public.desk_attach_pending_texts(org, pg_temp.grp(a), old_ticket, at, u, 1))
      = 'stale_view', 'attach refuses bad ID';
  end loop;
  assert (select status from pg_temp.reply(gen_random_uuid(), a, null)) = 'stale_view', 'reply refuses no count';
  assert pg_temp.state(a) = 'pending' and pg_temp.state(b) = 'pending', 'nothing touched';

  -- A changed number still says so.
  assert (select out_status from public.desk_start_conversation_reply(
    org, gen_random_uuid(), 'On it', kyle, at, '+14785557009', '+14787775799', a, 1)) = 'number_changed',
    'number_changed kept';

  -- Reply answers up to a only.
  select * into r from pg_temp.reply(req, a, 1);
  assert r.status = 'claimed', 'reply claimed, got ' || r.status;
  sent := r.id;
  assert (select answers_pending_ids from public.text_conversation_messages where id = sent) = array[a],
    'answers_pending_ids bounded';
  assert (select status from pg_temp.reply(req, null, null)) = 'duplicate', 'repeat is idempotent';
  perform public.desk_finish_conversation_reply(sent, 'sent', 'SMl5out', at);
  assert pg_temp.state(a) = 'answered' and pg_temp.state(b) = 'pending', 'only a answered';
  assert (select status from pg_temp.reply(gen_random_uuid(), sent, 1)) = 'stale_view', 'outbound ID refused';

  assert public.desk_record_text_delivery('SMl5out', 'undelivered', '30003', at) = 'applied', 'failed';
  select * into r from public.desk_start_text_retry(org, sent, kyle, at, '+14787775799');
  perform public.desk_finish_conversation_reply(r.out_conversation_message_id, 'sent', 'SMl5retry', at);
  assert pg_temp.state(b) = 'pending', 'retry keeps the bound';

  -- Same instant: id breaks the tie.
  c := pg_temp.receive('SMl5c', '2027-01-02 10:05Z');
  d := pg_temp.receive('SMl5d', '2027-01-02 10:05Z');
  if c > d then u := c; c := d; d := u; end if;
  assert public.desk_archive_pending_group(org, pg_temp.grp(b), c, 3) = 'archived', 'archived';
  assert pg_temp.state(b) = 'archived' and pg_temp.state(c) = 'archived', 'up to c archived';
  assert pg_temp.state(d) = 'pending', 'd stays pending';
  assert public.desk_archive_pending_group(org, pg_temp.grp(b), c, 3) = 'already_handled', 'repeat dismiss';
  assert public.desk_archive_pending_group(org, gen_random_uuid(), c, 3) = 'not_found', 'unknown group';

  -- Convert and attach refuse a group with an unseen text.
  assert (select out_status from public.desk_convert_pending_texts(org, pg_temp.grp(a), 'T', at, c, 3))
    = 'stale_view', 'convert refuses';
  assert (select out_status from public.desk_attach_pending_texts(org, pg_temp.grp(a), old_ticket, at, c, 3))
    = 'stale_view', 'attach refuses';
  assert (select status from public.tickets where id = old_ticket) = 'done', 'Ticket untouched';
  assert (select out_status from public.desk_convert_pending_texts(org, gen_random_uuid(), 'T', at, c, 3))
    = 'not_found', 'convert unknown group';

  -- An older Unmatched text assigned after the page loaded.
  perform public.desk_record_unmatched_text('SMl5u', '+14785557003', 'earlier', '2027-01-02 09:00Z');
  select id into u from public.unmatched_texts where provider_message_id = 'SMl5u';
  assert (select out_status from public.desk_assign_unmatched_texts_to_conversation(u, org, 'Sam', at))
    = 'assigned', 'assigned';
  select id into e from public.text_conversation_messages where provider_message_id = 'SMl5u';
  assert (select status from pg_temp.reply(gen_random_uuid(), d, 4)) = 'stale_view', 'reply sees backdated';
  assert public.desk_archive_pending_group(org, pg_temp.grp(d), d, 4) = 'stale_view', 'dismiss sees backdated';
  assert (select out_status from public.desk_convert_pending_texts(org, pg_temp.grp(d), 'T', at, d, 4))
    = 'stale_view', 'convert sees backdated';
  assert (select out_status from public.desk_attach_pending_texts(org, pg_temp.grp(d), old_ticket, at, d, 4))
    = 'stale_view', 'attach sees backdated';
  assert pg_temp.state(e) = 'pending', 'backdated text untouched';

  -- With the fresh view the whole group moves; repeats get the first result.
  select * into r from public.desk_attach_pending_texts(org, pg_temp.grp(d), old_ticket, at, d, 5);
  assert r.out_status = 'attached' and r.out_previous_status = 'done', 'attached';
  assert pg_temp.state(e) = 'attached' and pg_temp.state(d) = 'attached', 'whole group attached';
  select * into r from public.desk_attach_pending_texts(org, pg_temp.grp(d), old_ticket, at, c, 3);
  assert r.out_status = 'already_in_ticket' and r.out_ticket_id = old_ticket, 'repeat attach';

  update public.tickets set status = 'done' where id = old_ticket;
  f := pg_temp.receive('SMl5f', '2027-01-02 11:00Z');
  select * into r from public.desk_convert_pending_texts(org, pg_temp.grp(f), 'T', at, f, 6);
  assert r.out_status = 'converted' and (r.out_ticket->>'id')::uuid = r.out_ticket_id, 'converted';
  t := r.out_ticket_id;
  select * into r from public.desk_convert_pending_texts(org, pg_temp.grp(f), 'T', at, f, 6);
  assert r.out_status = 'already_in_ticket' and r.out_ticket_id = t, 'repeat convert';

  -- The overloads the code before this deploy calls still work.
  update public.tickets set status = 'done' where id = t;
  f := pg_temp.receive('SMl5g', '2027-01-02 11:30Z');
  assert public.desk_archive_pending_group(org, pg_temp.grp(f)) = 'archived', 'old overload works';
end $$;

reset role;
rollback;

\o
\echo 'inbox_seen_texts tests passed'
