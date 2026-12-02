-- Database tests for the ticket desk's transactional functions and grants
-- (#174 migrations). Run with supabase/tests/run-ticket-desk-tests.sh, which
-- applies every migration in order to a throwaway Supabase Postgres, then
-- runs this file with ON_ERROR_STOP. Any failed assert aborts with a
-- non-zero exit. Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null

-- Fixtures, as the migration owner: one client, Kyle's admin profile, and
-- a saved contact number.
insert into auth.users (id, email)
values ('00000000-0000-0000-0000-0000000000a1', 'kyle@example.test');
insert into public.profiles (id, email, role)
values ('00000000-0000-0000-0000-0000000000a1', 'kyle@example.test', 'admin');
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c001', 'Acme', 'acme'),
  ('00000000-0000-0000-0000-00000000c002', 'Globex', 'globex');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c001', 'Jane', '+14785550101');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description, done_at)
values
  ('00000000-0000-0000-0000-0000000000f1'::uuid, '00000000-0000-0000-0000-00000000c001', null,
    'portal', 'done', 'Hero image', 'swap it', '2026-12-01 09:00Z');

set role service_role;

-- 1. A joined text: claim, message, link and reopen in one call; a retry
--    posts nothing.
do $$
declare
  r record;
  v_count int;
begin
  select * into r from public.desk_append_client_text(
    'SMjoin1', '+14785550101', '2026-12-02 10:00Z',
    '00000000-0000-0000-0000-0000000000f1'::uuid, 'the one on the home page');
  assert r.message_id is not null, 'append: expected a message id';
  assert r.previous_status = 'done', 'append: expected previous status done';
  assert (select status from public.tickets where number = 1) = 'open', 'append: Done Ticket reopens';
  assert (select done_at from public.tickets where number = 1) is null, 'append: done_at cleared';
  assert (select message_id from public.inbound_texts where provider_message_id = 'SMjoin1') = r.message_id,
    'append: inbound text links its message';

  select count(*) into v_count from public.desk_append_client_text(
    'SMjoin1', '+14785550101', '2026-12-02 10:01Z',
    '00000000-0000-0000-0000-0000000000f1'::uuid, 'the one on the home page');
  assert v_count = 0, 'append retry: expected no row';
  assert (select count(*) from public.ticket_messages where body = 'the one on the home page') = 1,
    'append retry: expected one message';
end $$;

-- A failing append (unknown Ticket) leaves no claim behind.
do $$
begin
  begin
    perform public.desk_append_client_text(
      'SMjoin2', '+14785550101', '2026-12-02 10:02Z', gen_random_uuid(), 'lost?');
    assert false, 'append to unknown ticket: expected an error';
  exception when no_data_found or foreign_key_violation then
    null;
  end;
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMjoin2'),
    'failed append: claim rolled back';
end $$;

-- 2. Kyle's Relay reply: its log row (the claim) and message commit
--    together, once per MessageSid; a failure leaves no row behind.
do $$
declare
  v_first uuid;
  v_second uuid;
begin
  v_first := public.desk_post_relay_reply(
    'SMkyle1', 'on it', '2026-12-02 10:05Z', '00000000-0000-0000-0000-0000000000f1'::uuid,
    '00000000-0000-0000-0000-0000000000a1', 'on it', '2026-12-02 10:05Z');
  assert v_first is not null, 'relay post: expected a message';
  assert (select outcome from public.relay_replies where provider_message_id = 'SMkyle1') = 'relayed',
    'relay post: outcome relayed';
  assert (select message_id from public.relay_replies where provider_message_id = 'SMkyle1') = v_first,
    'relay post: row links the message';
  v_second := public.desk_post_relay_reply(
    'SMkyle1', 'on it', '2026-12-02 10:06Z', '00000000-0000-0000-0000-0000000000f1'::uuid,
    '00000000-0000-0000-0000-0000000000a1', 'on it', '2026-12-02 10:06Z');
  assert v_second is null, 'relay post retry: expected nothing posted';
  assert (select count(*) from public.ticket_messages where body = 'on it') = 1,
    'relay post retry: expected one message';

  -- An interrupted post (here: an unknown Ticket) leaves no claim.
  begin
    perform public.desk_post_relay_reply(
      'SMkyle9', 'lost?', '2026-12-02 10:07Z', gen_random_uuid(),
      '00000000-0000-0000-0000-0000000000a1', 'lost?', '2026-12-02 10:07Z');
    assert false, 'relay post to unknown ticket: expected an error';
  exception when no_data_found then
    null;
  end;
  assert not exists (select 1 from public.relay_replies where provider_message_id = 'SMkyle9'),
    'failed relay post: no claim left behind';

  -- A reply already logged as rejected never posts.
  insert into public.relay_replies (provider_message_id, body, outcome, reason)
  values ('SMkyle8', 'x', 'rejected', 'empty');
  assert public.desk_post_relay_reply(
    'SMkyle8', 'x', '2026-12-02 10:08Z', '00000000-0000-0000-0000-0000000000f1'::uuid,
    '00000000-0000-0000-0000-0000000000a1', 'x', '2026-12-02 10:08Z') is null,
    'relay post of a rejected reply: nothing posted';

  -- There is no bare claim: every row carries its outcome.
  begin
    insert into public.relay_replies (provider_message_id, body) values ('SMkyle7', 'x');
    assert false, 'relay reply without an outcome: expected an error';
  exception when not_null_violation then
    null;
  end;
end $$;

-- 3. `#new` moves the joined text's message onto a new Ticket, with Kyle's
--    reply there and the log row, once.
do $$
declare
  v_message uuid;
  r record;
  v_count int;
begin
  select message_id into v_message from public.inbound_texts where provider_message_id = 'SMjoin1';

  -- An interrupted split (a reply with no author) writes nothing.
  begin
    perform public.desk_split_text(
      'SMkyle2', '#new on it', '2026-12-02 10:09Z', v_message,
      '00000000-0000-0000-0000-0000000000f1'::uuid, 'x', null, 'on it', '2026-12-02 10:09Z');
    assert false, 'split reply without an author: expected an error';
  exception when null_value_not_allowed then
    null;
  end;
  assert not exists (select 1 from public.relay_replies where provider_message_id = 'SMkyle2'),
    'failed split: no claim left behind';
  assert (select count(*) from public.tickets) = 1, 'failed split: no new Ticket';

  select * into r from public.desk_split_text(
    'SMkyle2', '#new got it', '2026-12-02 10:10Z', v_message,
    '00000000-0000-0000-0000-0000000000f1'::uuid, 'the one on the home page',
    '00000000-0000-0000-0000-0000000000a1', 'got it', '2026-12-02 10:10Z');
  assert r.ticket_id is not null, 'split: expected a new Ticket';
  assert r.reply_message_id is not null, 'split: Kyle''s reply posted';
  assert (select ticket_id from public.ticket_messages where id = r.reply_message_id) = r.ticket_id,
    'split: the reply is on the new Ticket';
  assert (select ticket_id from public.ticket_messages where id = v_message) = r.ticket_id,
    'split: the client message moves';
  assert (select ticket_id from public.inbound_texts where provider_message_id = 'SMjoin1') = r.ticket_id,
    'split: the inbound link moves';
  assert (select channel from public.tickets where id = r.ticket_id) = 'text', 'split: Text Ticket';
  assert (select outcome from public.relay_replies where provider_message_id = 'SMkyle2') = 'split',
    'split: outcome recorded with the split';
  assert (select message_id from public.relay_replies where provider_message_id = 'SMkyle2') = r.reply_message_id,
    'split: row links the reply';
  assert exists (
    select 1 from public.ticket_messages
    where ticket_id = '00000000-0000-0000-0000-0000000000f1'::uuid
      and visibility = 'internal' and body = format('Split into #%s.', r.ticket_number)
  ), 'split: note on the original Ticket';

  -- The same reply again, or a second #new for the same text, splits nothing.
  select count(*) into v_count from public.desk_split_text(
    'SMkyle2', '#new', '2026-12-02 10:11Z', v_message,
    '00000000-0000-0000-0000-0000000000f1'::uuid, 'x', null, null, '2026-12-02 10:11Z');
  assert v_count = 0, 'split retry: expected nothing';
  select count(*) into v_count from public.desk_split_text(
    'SMkyle3', '#new', '2026-12-02 10:12Z', v_message,
    '00000000-0000-0000-0000-0000000000f1'::uuid, 'x', null, null, '2026-12-02 10:12Z');
  assert v_count = 0, 'second split of the same text: expected nothing';
  assert not exists (select 1 from public.relay_replies where provider_message_id = 'SMkyle3'),
    'second split: no claim written';
  assert (select count(*) from public.tickets) = 2, 'split: exactly one new Ticket';
end $$;

-- 4. Assigning an Unmatched text: one transaction, every pending text from
--    the number, never a number another client has.
insert into public.inbound_texts (provider_message_id, from_number, received_at)
values
  ('SMun1', '+14785550999', '2026-12-02 08:00Z'),
  ('SMun2', '+14785550999', '2026-12-02 08:05Z'),
  ('SMun3', '+14785550101', '2026-12-02 08:06Z');
insert into public.unmatched_texts (id, provider_message_id, from_number, body, received_at)
values
  ('00000000-0000-0000-0000-000000000001', 'SMun1', '+14785550999', 'hi this is Bob', '2026-12-02 08:00Z'),
  ('00000000-0000-0000-0000-000000000002', 'SMun2', '+14785550999', 'about the site', '2026-12-02 08:05Z'),
  ('00000000-0000-0000-0000-000000000003', 'SMun3', '+14785550101', 'from a saved number', '2026-12-02 08:06Z');
do $$
declare
  r record;
begin
  -- Jane's number is Acme's: Globex can't take it, and nothing changes.
  select * into r from public.desk_assign_unmatched_texts(
    '00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000c002', 'Jane',
    '{}'::jsonb, '2026-12-02 09:00Z');
  assert r.out_status = 'number_taken', 'assign: number saved to another client';
  assert (select outcome from public.unmatched_texts where provider_message_id = 'SMun3') = 'pending',
    'assign number_taken: text stays pending';

  select * into r from public.desk_assign_unmatched_texts(
    '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000c002', 'Bob',
    jsonb_build_object(
      '00000000-0000-0000-0000-000000000001', 'hi this is Bob',
      '00000000-0000-0000-0000-000000000002', 'about the site'),
    '2026-12-02 09:00Z');
  assert r.out_status = 'assigned', 'assign: assigned';
  assert r.out_saved_contact, 'assign: number newly saved';
  assert (select organization_id from public.contact_phone_numbers where phone_e164 = '+14785550999')
    = '00000000-0000-0000-0000-00000000c002', 'assign: number saved to Globex';
  assert (select title from public.tickets where id = r.out_ticket_id) = 'hi this is Bob',
    'assign: the oldest text opens the Ticket';
  assert (select count(*) from public.ticket_messages where ticket_id = r.out_ticket_id and body = 'about the site') = 1,
    'assign: later texts join as messages';
  assert (select count(*) from public.inbound_texts where ticket_id = r.out_ticket_id) = 2,
    'assign: both inbound texts linked';
  assert (select count(*) from public.unmatched_texts where ticket_id = r.out_ticket_id and outcome = 'assigned') = 2,
    'assign: both texts assigned';

  -- Again: already assigned, no second Ticket.
  select * into r from public.desk_assign_unmatched_texts(
    '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000c002', 'Bob',
    '{}'::jsonb, '2026-12-02 09:01Z');
  assert r.out_status = 'assigned_already', 'assign retry: already assigned';
  assert (select count(*) from public.tickets where organization_id = '00000000-0000-0000-0000-00000000c002') = 1,
    'assign retry: one Ticket';
end $$;

-- 3b. The split-off text opened its new Ticket: `#new` against that Ticket
--     finds nothing to move, and logs nothing.
do $$
declare
  v_message uuid;
  v_ticket uuid;
  v_count int;
  v_tickets int := (select count(*) from public.tickets);
begin
  select message_id, ticket_id into v_message, v_ticket
  from public.inbound_texts where provider_message_id = 'SMjoin1';
  assert (select opens_ticket from public.inbound_texts where provider_message_id = 'SMjoin1'),
    'split: the moved text opens its new Ticket';
  select count(*) into v_count from public.desk_split_text(
    'SMkyle4', '#new', '2026-12-02 10:13Z', v_message, v_ticket, 'x', null, null, '2026-12-02 10:13Z');
  assert v_count = 0, 'split of a split-off text from its new Ticket: expected nothing';
  assert not exists (select 1 from public.relay_replies where provider_message_id = 'SMkyle4'),
    'split of a split-off text: no claim written';
  assert (select count(*) from public.tickets) = v_tickets, 'split again: no new Ticket';
end $$;

-- 6. A text that opens a Text Ticket: claim, Ticket and link in one call;
--    a retry opens nothing, and a failure leaves no claim.
do $$
declare
  v_ticket uuid;
  v_again uuid;
begin
  v_ticket := public.desk_open_text_ticket(
    'SMopen1', '+14785550101', '2026-12-02 11:00Z',
    '00000000-0000-0000-0000-00000000c001', 'The form is broken', 'The form is broken');
  assert v_ticket is not null, 'open: expected a Ticket';
  assert (select channel from public.tickets where id = v_ticket) = 'text', 'open: Text Ticket';
  assert (select created_by from public.tickets where id = v_ticket) is null, 'open: no created_by';
  assert (select ticket_id from public.inbound_texts where provider_message_id = 'SMopen1') = v_ticket,
    'open: the text links its Ticket';
  assert (select opens_ticket from public.inbound_texts where provider_message_id = 'SMopen1'),
    'open: the text is the Ticket''s opener';

  v_again := public.desk_open_text_ticket(
    'SMopen1', '+14785550101', '2026-12-02 11:01Z',
    '00000000-0000-0000-0000-00000000c001', 'The form is broken', 'The form is broken');
  assert v_again is null, 'open retry: expected nothing';
  assert (select count(*) from public.tickets where title = 'The form is broken') = 1,
    'open retry: one Ticket';

  begin
    perform public.desk_open_text_ticket(
      'SMopen2', '+14785550101', '2026-12-02 11:02Z', gen_random_uuid(), 'lost?', 'lost?');
    assert false, 'open for unknown client: expected an error';
  exception when foreign_key_violation then
    null;
  end;
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMopen2'),
    'failed open: claim rolled back';
end $$;

-- 7. A carrier keyword: claim and consent row in one call.
do $$
begin
  assert public.desk_record_text_keyword('SMstop1', '+14785550177', '2026-12-02 11:10Z', 'STOP', false),
    'keyword: recorded';
  assert not public.desk_record_text_keyword('SMstop1', '+14785550177', '2026-12-02 11:11Z', 'STOP', false),
    'keyword retry: not recorded again';
  assert (select count(*) from public.sms_consents where phone_e164 = '+14785550177') = 1,
    'keyword: one consent row';
  assert public.sms_is_opted_out('+14785550177'), 'keyword: STOP opts the number out';

  assert public.desk_record_text_keyword('SMhelp1', '+14785550177', '2026-12-02 11:12Z', null, null),
    'HELP: claimed';
  assert (select count(*) from public.sms_consents where phone_e164 = '+14785550177') = 1,
    'HELP: no consent row';

  begin
    perform public.desk_record_text_keyword('SMbad1', '+14785550177', '2026-12-02 11:13Z', 'HELLO', false);
    assert false, 'non-keyword: expected a check violation';
  exception when check_violation then
    null;
  end;
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMbad1'),
    'failed keyword: claim rolled back';
end $$;

-- 8. An Unmatched text: claim and record in one call.
do $$
declare
  r record;
  v_count int;
begin
  select * into r from public.desk_record_unmatched_text(
    'SMstranger1', '+14785550888', 'who is this?', '2026-12-02 11:20Z');
  assert r.id is not null and r.outcome = 'pending', 'unmatched: recorded as pending';
  select count(*) into v_count from public.desk_record_unmatched_text(
    'SMstranger1', '+14785550888', 'who is this?', '2026-12-02 11:21Z');
  assert v_count = 0, 'unmatched retry: expected nothing';

  begin
    perform public.desk_record_unmatched_text('SMstranger2', '+14785550888', null, '2026-12-02 11:22Z');
    assert false, 'unmatched without a body: expected an error';
  exception when not_null_violation then
    null;
  end;
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMstranger2'),
    'failed unmatched: claim rolled back';
end $$;

-- 9. A portal or email reply: the reopen is decided at write time.
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f1'::uuid;
  r record;
  v_count int;
begin
  update public.tickets set status = 'done', done_at = '2026-12-02 11:30Z' where id = v_ticket;

  select * into r from public.desk_post_ticket_reply(
    v_ticket, null, 'public', 'email', 'it broke again', '<msg-1@example.test>',
    '2026-12-02 11:31Z', true);
  assert not r.duplicate and r.reopened and r.previous_status = 'done', 'reply: reopens a Done Ticket';
  assert (select status from public.tickets where id = v_ticket) = 'open', 'reply: Ticket is open';
  assert (select done_at from public.tickets where id = v_ticket) is null, 'reply: done_at cleared';

  select * into r from public.desk_post_ticket_reply(
    v_ticket, null, 'public', 'email', 'it broke again', '<msg-1@example.test>',
    '2026-12-02 11:32Z', true);
  assert r.duplicate and not r.reopened, 'reply retry: duplicate';
  assert (select count(*) from public.ticket_messages where external_message_id = '<msg-1@example.test>') = 1,
    'reply retry: one message';

  update public.tickets set status = 'waiting_on_client' where id = v_ticket;
  select * into r from public.desk_post_ticket_reply(
    v_ticket, '00000000-0000-0000-0000-0000000000a1', 'internal', 'portal', 'note to self', null,
    '2026-12-02 11:33Z', false);
  assert not r.reopened, 'Kyle''s reply: never reopens';
  assert (select status from public.tickets where id = v_ticket) = 'waiting_on_client',
    'Kyle''s reply: state unchanged';

  select count(*) into v_count from public.desk_post_ticket_reply(
    gen_random_uuid(), null, 'public', 'portal', 'x', null, '2026-12-02 11:34Z', true);
  assert v_count = 0, 'reply to a missing Ticket: no row';
end $$;

-- 10. The Notion sync's Done: the Ticket, its note and the task's Done
--     marker in one call, fenced on the revision the sync read.
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f1'::uuid;
  v_revision timestamptz;
  r record;
  v_count int;
begin
  update public.tickets set status = 'open', done_at = null where id = v_ticket;
  insert into public.ticket_notion_tasks (ticket_id, organization_id, notion_task_id, notion_status)
  values (v_ticket, '00000000-0000-0000-0000-00000000c001', 'notion-task-1', 'To do');
  select updated_at into v_revision from public.tickets where id = v_ticket;

  -- A stale revision (the Ticket changed since the read) does nothing.
  select count(*) into v_count from public.desk_complete_ticket_from_notion(
    v_ticket, v_revision - interval '1 second', '2026-12-02 12:00Z', 'Status changed from Open to Done.');
  assert v_count = 0, 'notion done, stale revision: no row';
  assert (select status from public.tickets where id = v_ticket) = 'open', 'notion done, stale: still open';
  assert (select notion_status from public.ticket_notion_tasks where ticket_id = v_ticket) = 'To do',
    'notion done, stale: marker unchanged';

  select * into r from public.desk_complete_ticket_from_notion(
    v_ticket, v_revision, '2026-12-02 12:00Z', 'Status changed from Open to Done.');
  assert r.previous_status = 'open', 'notion done: previous status';
  assert (select status from public.tickets where id = v_ticket) = 'done', 'notion done: Ticket is Done';
  assert (select done_at from public.tickets where id = v_ticket) = '2026-12-02 12:00Z',
    'notion done: done_at';
  assert (select notion_status from public.ticket_notion_tasks where ticket_id = v_ticket) = 'Done',
    'notion done: task marker written with the Done';
  assert exists (
    select 1 from public.ticket_messages
    where ticket_id = v_ticket and is_system and visibility = 'public'
      and body = 'Status changed from Open to Done.'
  ), 'notion done: status note';

  -- Kept for the next blocks: each runs in its own transaction, so the
  -- reply below gets a new updated_at.
  perform set_config('desk_test.revision', v_revision::text, false);
end $$;

-- A client reply after the Done (its own transaction) reopens it...
do $$
begin
  perform public.desk_post_ticket_reply(
    '00000000-0000-0000-0000-0000000000f1'::uuid, null, 'public', 'portal', 'one more thing', null,
    '2026-12-02 12:01Z', true);
  assert (select status from public.tickets where id = '00000000-0000-0000-0000-0000000000f1'::uuid) = 'open',
    'reply after Done: reopened';
end $$;

-- ...and the same fence can't finish it again.
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f1'::uuid;
  v_count int;
begin
  select count(*) into v_count from public.desk_complete_ticket_from_notion(
    v_ticket, current_setting('desk_test.revision')::timestamptz, '2026-12-02 12:02Z',
    'Status changed from Open to Done.');
  assert v_count = 0, 'notion done replayed after a reopen: no row';
  assert (select status from public.tickets where id = v_ticket) = 'open', 'replayed Done: still open';
end $$;

-- 11. A client's reopen marks the Notion reset as pending in its own
--     transaction, and the sync can't finish the Ticket until the desk
--     clears it (only the reset it read: a newer one stays).
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f1'::uuid;
  v_token uuid;
  v_revision timestamptz;
  v_count int;
begin
  select reset_pending into v_token from public.ticket_notion_tasks where ticket_id = v_ticket;
  assert v_token is not null, 'reply reopening a Done Ticket: Notion reset pending';

  -- The sync reads the reopened Ticket's current revision next to the
  -- task's old Done: it still can't finish it.
  select updated_at into v_revision from public.tickets where id = v_ticket;
  select count(*) into v_count from public.desk_complete_ticket_from_notion(
    v_ticket, v_revision, '2026-12-02 12:03Z', 'Status changed from Open to Done.');
  assert v_count = 0, 'notion done with a reset pending: no row';
  assert (select status from public.tickets where id = v_ticket) = 'open', 'reset pending: still open';

  -- Clearing with another reopen's token changes nothing.
  update public.ticket_notion_tasks
  set notion_status = 'To do', reset_pending = null
  where ticket_id = v_ticket and reset_pending = gen_random_uuid();
  get diagnostics v_count = row_count;
  assert v_count = 0, 'stale reset: nothing cleared';

  -- The desk reset Notion: it clears the marker it read.
  update public.ticket_notion_tasks
  set notion_status = 'To do', reset_pending = null
  where ticket_id = v_ticket and reset_pending = v_token;
  get diagnostics v_count = row_count;
  assert v_count = 1, 'reset done: marker cleared';
end $$;

-- Once the reset is done, Kyle's real Done in Notion finishes it.
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f1'::uuid;
  v_count int;
begin
  select count(*) into v_count from public.desk_complete_ticket_from_notion(
    v_ticket, (select updated_at from public.tickets where id = v_ticket), '2026-12-02 12:04Z',
    'Status changed from Open to Done.');
  assert v_count = 1, 'notion done after the reset: finishes the Ticket';
end $$;

-- Kyle closed it in the admin (the marker stays To do); a joined text
-- reopens it and marks the reset pending in the same transaction.
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f1'::uuid;
  v_count int;
begin
  update public.ticket_notion_tasks set notion_status = 'To do' where ticket_id = v_ticket;
  update public.tickets set status = 'done', done_at = '2026-12-02 12:05Z' where id = v_ticket;
  perform public.desk_append_client_text(
    'SMgap1', '+14785550101', '2026-12-02 12:06Z', v_ticket, 'still broken');
  assert (select status from public.tickets where id = v_ticket) = 'open', 'joined text: reopened';
  assert (select reset_pending from public.ticket_notion_tasks where ticket_id = v_ticket) is not null,
    'joined text reopening a Done Ticket: Notion reset pending';
  select count(*) into v_count from public.desk_complete_ticket_from_notion(
    v_ticket, (select updated_at from public.tickets where id = v_ticket), '2026-12-02 12:07Z',
    'Status changed from Open to Done.');
  assert v_count = 0, 'joined text reopen: the sync can''t finish it before the reset';
end $$;

-- A reply that only reopens a Waiting-on-client Ticket marks nothing.
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f1'::uuid;
begin
  update public.ticket_notion_tasks set reset_pending = null where ticket_id = v_ticket;
  update public.tickets set status = 'waiting_on_client' where id = v_ticket;
  perform public.desk_post_ticket_reply(
    v_ticket, null, 'public', 'portal', 'here you go', null, '2026-12-02 12:08Z', true);
  assert (select reset_pending from public.ticket_notion_tasks where ticket_id = v_ticket) is null,
    'waiting reopen: no Notion reset';
end $$;

-- 12. IGNORE from Kyle: the dismissal and its relay_replies row are one
--     transaction keyed by the MessageSid, which is checked first.
insert into public.unmatched_texts (id, provider_message_id, from_number, body, received_at)
values
  ('00000000-0000-0000-0000-0000000000b1', 'SMspam1', '+14785550777', 'cheap followers', '2026-12-02 13:00Z'),
  ('00000000-0000-0000-0000-0000000000b2', 'SMspam2', '+14785550778', 'is this Kyle?', '2026-12-02 13:05Z'),
  ('00000000-0000-0000-0000-0000000000b3', 'SMspam3', '+14785550779', 'quote please', '2026-12-02 13:06Z');
do $$
declare
  v_result text;
begin
  v_result := public.desk_ignore_unmatched_text_by_relay(
    'SMig1', 'IGNORE', '2026-12-02 13:01Z', '00000000-0000-0000-0000-0000000000b1', '2026-12-02 13:01Z');
  assert v_result = 'ignored', 'ignore: ignored';
  assert (select outcome from public.unmatched_texts where id = '00000000-0000-0000-0000-0000000000b1') = 'ignored',
    'ignore: text dismissed';
  assert (select outcome from public.relay_replies where provider_message_id = 'SMig1') = 'ignored',
    'ignore: logged as ignored';

  -- The webhook is retried after a newer [unknown] alert: the retry is
  -- routed to that newer text, but the MessageSid stops it.
  v_result := public.desk_ignore_unmatched_text_by_relay(
    'SMig1', 'IGNORE', '2026-12-02 13:06Z', '00000000-0000-0000-0000-0000000000b2', '2026-12-02 13:06Z');
  assert v_result = 'duplicate', 'ignore replay: duplicate';
  assert (select outcome from public.unmatched_texts where id = '00000000-0000-0000-0000-0000000000b2') = 'pending',
    'ignore replay: the newer text stays pending';
  assert (select count(*) from public.relay_replies where provider_message_id = 'SMig1') = 1,
    'ignore replay: one row';
end $$;

-- Interrupted after the dismissal: nothing stays, and the replay does it once.
do $$
declare
  v_result text;
begin
  begin
    perform public.desk_ignore_unmatched_text_by_relay(
      'SMig2', 'IGNORE', '2026-12-02 13:07Z', '00000000-0000-0000-0000-0000000000b3', '2026-12-02 13:07Z');
    raise exception 'interrupted';
  exception when raise_exception then
    null;
  end;
  assert (select outcome from public.unmatched_texts where id = '00000000-0000-0000-0000-0000000000b3') = 'pending',
    'interrupted ignore: dismissal rolled back';
  assert not exists (select 1 from public.relay_replies where provider_message_id = 'SMig2'),
    'interrupted ignore: no row';

  v_result := public.desk_ignore_unmatched_text_by_relay(
    'SMig2', 'IGNORE', '2026-12-02 13:08Z', '00000000-0000-0000-0000-0000000000b3', '2026-12-02 13:08Z');
  assert v_result = 'ignored', 'ignore after interruption: ignored';
  v_result := public.desk_ignore_unmatched_text_by_relay(
    'SMig2', 'IGNORE', '2026-12-02 13:09Z', '00000000-0000-0000-0000-0000000000b3', '2026-12-02 13:09Z');
  assert v_result = 'duplicate', 'ignore after interruption, replayed: duplicate';
  assert (select count(*) from public.relay_replies where provider_message_id = 'SMig2') = 1,
    'ignore after interruption: one row';
end $$;

-- An assigned text isn't dismissed (rejected), and an unknown one is
-- rejected; each is logged once.
do $$
declare
  v_result text;
begin
  v_result := public.desk_ignore_unmatched_text_by_relay(
    'SMig3', 'IGNORE', '2026-12-02 13:10Z', '00000000-0000-0000-0000-000000000001', '2026-12-02 13:10Z');
  assert v_result = 'already_assigned', 'ignore assigned: rejected';
  assert (select outcome from public.unmatched_texts where id = '00000000-0000-0000-0000-000000000001') = 'assigned',
    'ignore assigned: unchanged';
  assert (select reason from public.relay_replies where provider_message_id = 'SMig3') = 'already_assigned',
    'ignore assigned: logged with its reason';

  v_result := public.desk_ignore_unmatched_text_by_relay(
    'SMig4', 'IGNORE', '2026-12-02 13:11Z', gen_random_uuid(), '2026-12-02 13:11Z');
  assert v_result = 'not_found', 'ignore unknown: not found';
  assert (select reason from public.relay_replies where provider_message_id = 'SMig4') = 'unmatched_text',
    'ignore unknown: logged as rejected';
end $$;

reset role;

-- 5. Grants: the signed-in role reads phones and Notion links (RLS picks
--    the rows) and can't run the desk's functions; anon gets nothing.
do $$
begin
  assert has_table_privilege('authenticated', 'public.contact_phone_numbers', 'select'),
    'authenticated can select contact_phone_numbers';
  assert not has_table_privilege('authenticated', 'public.contact_phone_numbers', 'insert'),
    'authenticated cannot insert contact_phone_numbers';
  assert has_table_privilege('authenticated', 'public.organization_notion_links', 'select'),
    'authenticated can select organization_notion_links';
  assert not has_table_privilege('authenticated', 'public.organization_notion_links', 'update'),
    'authenticated cannot update organization_notion_links';
  assert not has_table_privilege('authenticated', 'public.ticket_notion_tasks', 'select'),
    'authenticated cannot select ticket_notion_tasks';
  assert not has_table_privilege('anon', 'public.contact_phone_numbers', 'select'),
    'anon cannot select contact_phone_numbers';
  assert not has_function_privilege('authenticated',
    'public.desk_append_client_text(text, text, timestamptz, uuid, text)', 'execute'),
    'authenticated cannot append client texts';
  assert not has_function_privilege('authenticated',
    'public.desk_split_text(text, text, timestamptz, uuid, uuid, text, uuid, text, timestamptz)', 'execute'),
    'authenticated cannot split';
  assert not has_function_privilege('anon',
    'public.desk_assign_unmatched_texts(uuid, uuid, text, jsonb, timestamptz)', 'execute'),
    'anon cannot assign';
  assert has_function_privilege('service_role',
    'public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)', 'execute'),
    'service_role can post relay replies';
  assert not has_function_privilege('authenticated',
    'public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)', 'execute'),
    'authenticated cannot post relay replies';
  assert not has_function_privilege('authenticated',
    'public.desk_complete_ticket_from_notion(uuid, timestamptz, timestamptz, text)', 'execute'),
    'authenticated cannot complete tickets from Notion';
  assert has_function_privilege('service_role',
    'public.desk_complete_ticket_from_notion(uuid, timestamptz, timestamptz, text)', 'execute'),
    'service_role can complete tickets from Notion';
  assert not has_function_privilege('authenticated',
    'public.desk_open_text_ticket(text, text, timestamptz, uuid, text, text)', 'execute'),
    'authenticated cannot open text tickets';
  assert not has_function_privilege('authenticated',
    'public.desk_record_text_keyword(text, text, timestamptz, text, boolean)', 'execute'),
    'authenticated cannot record keywords';
  assert not has_function_privilege('anon',
    'public.desk_record_unmatched_text(text, text, text, timestamptz)', 'execute'),
    'anon cannot record unmatched texts';
  assert not has_function_privilege('authenticated',
    'public.desk_post_ticket_reply(uuid, uuid, public.ticket_message_visibility, public.ticket_channel, text, text, timestamptz, boolean)',
    'execute'),
    'authenticated cannot post desk replies';
  assert has_function_privilege('service_role',
    'public.desk_post_ticket_reply(uuid, uuid, public.ticket_message_visibility, public.ticket_channel, text, text, timestamptz, boolean)',
    'execute'),
    'service_role can post desk replies';
  assert not has_function_privilege('authenticated',
    'public.desk_ignore_unmatched_text_by_relay(text, text, timestamptz, uuid, timestamptz)', 'execute'),
    'authenticated cannot ignore unmatched texts by relay';
  assert has_function_privilege('service_role',
    'public.desk_ignore_unmatched_text_by_relay(text, text, timestamptz, uuid, timestamptz)', 'execute'),
    'service_role can ignore unmatched texts by relay';
end $$;

\o
select 'ticket_desk database tests passed';
