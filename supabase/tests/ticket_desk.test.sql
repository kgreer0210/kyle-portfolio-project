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
begin
  select * into r from public.desk_append_client_text(
    'SMjoin1', '+14785550101', '2026-12-02 10:00Z', '00000000-0000-0000-0000-00000000c001'::uuid,
    '00000000-0000-0000-0000-0000000000f1'::uuid, 'the one on the home page');
  assert r.out_status = 'appended', 'append: appended';
  assert r.out_message_id is not null, 'append: expected a message id';
  assert r.out_previous_status = 'done', 'append: expected previous status done';
  assert (select status from public.tickets where number = 1) = 'open', 'append: Done Ticket reopens';
  assert (select done_at from public.tickets where number = 1) is null, 'append: done_at cleared';
  assert (select message_id from public.inbound_texts where provider_message_id = 'SMjoin1') = r.out_message_id,
    'append: inbound text links its message';

  select * into r from public.desk_append_client_text(
    'SMjoin1', '+14785550101', '2026-12-02 10:01Z', '00000000-0000-0000-0000-00000000c001'::uuid,
    '00000000-0000-0000-0000-0000000000f1'::uuid, 'the one on the home page');
  assert r.out_status = 'duplicate', 'append retry: duplicate';
  assert (select count(*) from public.ticket_messages where body = 'the one on the home page') = 1,
    'append retry: expected one message';
end $$;

-- A failing append (unknown Ticket) leaves no claim behind.
do $$
begin
  begin
    perform public.desk_append_client_text(
      'SMjoin2', '+14785550101', '2026-12-02 10:02Z', '00000000-0000-0000-0000-00000000c001'::uuid,
      gen_random_uuid(), 'lost?');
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
  -- The new Ticket's row comes back with the split: no read after the commit.
  assert (r.out_ticket ->> 'id')::uuid = r.ticket_id, 'split: returns the new Ticket row';
  assert (r.out_ticket ->> 'number')::bigint = r.ticket_number, 'split: row has its number';
  assert r.out_ticket -> 'organizations' ->> 'name' = 'Acme', 'split: row has the client name';
  assert (r.out_ticket ->> 'updated_at') is not null, 'split: row has its revision';
  -- Its follow-up commits with it, unclaimed, with the reply to deliver.
  assert (select kind from public.ticket_follow_ups where ticket_id = r.ticket_id) = 'split',
    'split: follow-up recorded';
  assert (select reply_message_id from public.ticket_follow_ups where ticket_id = r.ticket_id) = r.reply_message_id,
    'split: follow-up has the reply';
  assert (select split_from_ticket_id from public.ticket_follow_ups where ticket_id = r.ticket_id)
    = '00000000-0000-0000-0000-0000000000f1'::uuid, 'split: follow-up has the original Ticket';
  assert (select claimed_at from public.ticket_follow_ups where ticket_id = r.ticket_id) is null,
    'split: follow-up starts unclaimed';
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

  -- The follow-up is claimed once; a second claim while it is live gets
  -- nothing; an expired claim is taken over; a done one never is.
  assert (public.desk_claim_ticket_follow_up(r.ticket_id) ->> 'kind') = 'split', 'follow-up: claimed';
  assert public.desk_claim_ticket_follow_up(r.ticket_id) is null, 'follow-up: live claim held';
  update public.ticket_follow_ups set claimed_at = now() - interval '11 minutes' where ticket_id = r.ticket_id;
  assert public.desk_claim_ticket_follow_up(r.ticket_id) is not null, 'follow-up: expired claim taken over';
  update public.ticket_follow_ups set done_at = now(), claimed_at = now() - interval '11 minutes'
  where ticket_id = r.ticket_id;
  assert public.desk_claim_ticket_follow_up(r.ticket_id) is null, 'follow-up: done is never claimed';
  assert public.desk_claim_ticket_follow_up(gen_random_uuid()) is null, 'follow-up: none for an unknown Ticket';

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
  assert (r.out_ticket ->> 'id')::uuid = r.out_ticket_id, 'assign: returns the new Ticket row';
  assert r.out_ticket -> 'organizations' ->> 'name' = 'Globex', 'assign: row has the client name';
  assert (select kind from public.ticket_follow_ups where ticket_id = r.out_ticket_id) = 'assignment',
    'assign: follow-up recorded';
  assert (select welcome_phone from public.ticket_follow_ups where ticket_id = r.out_ticket_id) = '+14785550999',
    'assign: follow-up welcomes the newly saved number';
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
  assert r.out_ticket is null, 'assign retry: no row';
  assert (select count(*) from public.ticket_follow_ups f join public.tickets t on t.id = f.ticket_id
    where t.organization_id = '00000000-0000-0000-0000-00000000c002') = 1, 'assign retry: one follow-up';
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

-- 6. A text that opens a Text Ticket: claim, Ticket and link in one call,
--    returning the new Ticket's row; a retry opens nothing, and a failure
--    leaves no claim.
do $$
declare
  r record;
  v_ticket uuid;
begin
  select * into r from public.desk_open_text_ticket(
    'SMopen1', '+14785550101', '2026-12-02 11:00Z',
    '00000000-0000-0000-0000-00000000c001', 'The form is broken', 'The form is broken', 'infinity');
  assert r.out_status = 'opened', 'open: opened';
  v_ticket := (r.out_ticket ->> 'id')::uuid;
  assert v_ticket is not null, 'open: expected a Ticket';
  assert (r.out_ticket ->> 'number')::bigint = (select number from public.tickets where id = v_ticket),
    'open: returns the assigned number';
  assert r.out_ticket -> 'organizations' ->> 'name' = 'Acme', 'open: returns the client''s name';
  assert (r.out_ticket ->> 'updated_at')::timestamptz = (select updated_at from public.tickets where id = v_ticket),
    'open: returns the revision';
  assert r.out_ticket ->> 'channel' = 'text' and r.out_ticket ->> 'title' = 'The form is broken',
    'open: returns the row';
  assert (select channel from public.tickets where id = v_ticket) = 'text', 'open: Text Ticket';
  assert (select created_by from public.tickets where id = v_ticket) is null, 'open: no created_by';
  assert (select ticket_id from public.inbound_texts where provider_message_id = 'SMopen1') = v_ticket,
    'open: the text links its Ticket';
  assert (select opens_ticket from public.inbound_texts where provider_message_id = 'SMopen1'),
    'open: the text is the Ticket''s opener';

  select * into r from public.desk_open_text_ticket(
    'SMopen1', '+14785550101', '2026-12-02 11:01Z',
    '00000000-0000-0000-0000-00000000c001', 'The form is broken', 'The form is broken', 'infinity');
  assert r.out_status = 'duplicate' and r.out_ticket is null, 'open retry: duplicate';
  assert (select count(*) from public.tickets where title = 'The form is broken') = 1,
    'open retry: one Ticket';

  -- A client the number isn't saved to: rerouted, nothing written.
  select * into r from public.desk_open_text_ticket(
    'SMopen2', '+14785550101', '2026-12-02 11:02Z', gen_random_uuid(), 'lost?', 'lost?', 'infinity');
  assert r.out_status = 'rerouted', 'open for another client: rerouted';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMopen2'),
    'open rerouted: no claim';

  -- A failure after the claim rolls the claim back.
  begin
    perform public.desk_open_text_ticket(
      'SMopen3', '+14785550101', '2026-12-02 11:02Z',
      '00000000-0000-0000-0000-00000000c001', null, 'lost?', 'infinity');
    assert false, 'open without a title: expected an error';
  exception when not_null_violation then
    null;
  end;
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMopen3'),
    'failed open: claim rolled back';
end $$;

-- 6b. The number left the client between the desk's lookup and the write:
--     both functions re-check it under its lock and write nothing.
do $$
declare
  r record;
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f1'::uuid;
  v_messages int := (select count(*) from public.ticket_messages);
  v_tickets int := (select count(*) from public.tickets);
begin
  insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
  values ('00000000-0000-0000-0000-00000000c001', 'Moving', '+14785550166');

  -- Moved to Globex: an append to Acme's Ticket, or an open for Acme, is rerouted.
  update public.contact_phone_numbers
  set organization_id = '00000000-0000-0000-0000-00000000c002'
  where phone_e164 = '+14785550166';
  select * into r from public.desk_append_client_text(
    'SMmove1', '+14785550166', '2026-12-02 11:03Z', '00000000-0000-0000-0000-00000000c001'::uuid,
    v_ticket, 'Synthetic private text');
  assert r.out_status = 'rerouted', 'append after the number moved: rerouted';
  select * into r from public.desk_open_text_ticket(
    'SMmove1', '+14785550166', '2026-12-02 11:03Z', '00000000-0000-0000-0000-00000000c001',
    'Synthetic private text', 'Synthetic private text', 'infinity');
  assert r.out_status = 'rerouted', 'open after the number moved: rerouted';

  -- The expected client must own the Ticket too.
  select * into r from public.desk_append_client_text(
    'SMmove1', '+14785550166', '2026-12-02 11:03Z', '00000000-0000-0000-0000-00000000c002'::uuid,
    v_ticket, 'Synthetic private text');
  assert r.out_status = 'rerouted', 'append to another client''s Ticket: rerouted';

  -- Removed: rerouted as well.
  delete from public.contact_phone_numbers where phone_e164 = '+14785550166';
  select * into r from public.desk_append_client_text(
    'SMmove1', '+14785550166', '2026-12-02 11:03Z', '00000000-0000-0000-0000-00000000c001'::uuid,
    v_ticket, 'Synthetic private text');
  assert r.out_status = 'rerouted', 'append after the number was removed: rerouted';

  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMmove1'),
    'rerouted: no claim';
  assert (select count(*) from public.ticket_messages) = v_messages, 'rerouted: no message';
  assert (select count(*) from public.tickets) = v_tickets, 'rerouted: no Ticket';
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
begin
  select * into r from public.desk_record_unmatched_text(
    'SMstranger1', '+14785550888', 'who is this?', '2026-12-02 11:20Z');
  assert r.out_status = 'recorded', 'unmatched: recorded';
  assert r.out_unmatched_text ->> 'id' is not null
    and r.out_unmatched_text ->> 'outcome' = 'pending', 'unmatched: recorded as pending';
  assert (select count(*) from public.unmatched_texts where provider_message_id = 'SMstranger1') = 1,
    'unmatched: one row';
  select * into r from public.desk_record_unmatched_text(
    'SMstranger1', '+14785550888', 'who is this?', '2026-12-02 11:21Z');
  assert r.out_status = 'duplicate' and r.out_unmatched_text is null, 'unmatched retry: duplicate';
  assert (select count(*) from public.unmatched_texts where provider_message_id = 'SMstranger1') = 1,
    'unmatched retry: still one row';

  -- A number saved to a client by the time it runs (an assignment, say):
  -- 'matched', nothing claimed, so the desk routes it as a client text.
  select * into r from public.desk_record_unmatched_text(
    'SMsaved1', '+14785550999', 'Bob again', '2026-12-02 11:23Z');
  assert r.out_status = 'matched', 'unmatched from a saved number: matched';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMsaved1'),
    'matched: no claim';
  assert not exists (select 1 from public.unmatched_texts where provider_message_id = 'SMsaved1'),
    'matched: no Unmatched text';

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
    'SMgap1', '+14785550101', '2026-12-02 12:06Z', '00000000-0000-0000-0000-00000000c001'::uuid,
    v_ticket, 'still broken');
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

-- 12b. Claiming a Notion reset: only for the marker value read, once while
--      a claim is live, and only the claim's token clears the marker.
--      (pg_temp.task_rev reads the current revision: these checks are about
--      the token; 12c covers a stale revision.)
create function pg_temp.task_rev(p_ticket uuid) returns bigint language sql stable as $$
  select task_revision from public.ticket_notion_tasks where ticket_id = p_ticket
$$;
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000000f2'::uuid, '00000000-0000-0000-0000-00000000c001', null,
  'portal', 'open', 'Claim test', 'claim');
insert into public.ticket_notion_tasks (ticket_id, organization_id, notion_task_id, notion_status, reset_pending)
values ('00000000-0000-0000-0000-0000000000f2'::uuid, '00000000-0000-0000-0000-00000000c001',
  'notion-task-claim', 'To do', '00000000-0000-0000-0000-00000000aaa1');
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f2'::uuid;
  v_token uuid;
  v_other uuid;
  v_count int;
begin
  -- A stale read claims nothing.
  assert public.desk_claim_notion_task_reset(v_ticket, gen_random_uuid(), pg_temp.task_rev(v_ticket)) is null,
    'claim with a stale token: nothing';
  assert public.desk_claim_notion_task_reset(v_ticket, null, pg_temp.task_rev(v_ticket)) is null,
    'claim with a null read while a reset is pending: nothing';

  v_token := public.desk_claim_notion_task_reset(v_ticket, '00000000-0000-0000-0000-00000000aaa1', pg_temp.task_rev(v_ticket));
  assert v_token is not null and v_token <> '00000000-0000-0000-0000-00000000aaa1',
    'claim: swaps in a new token';
  assert (select reset_pending from public.ticket_notion_tasks where ticket_id = v_ticket) = v_token,
    'claim: marker holds the token';
  -- Someone who read the old value, or the new one, can't claim while it's live.
  assert public.desk_claim_notion_task_reset(v_ticket, '00000000-0000-0000-0000-00000000aaa1', pg_temp.task_rev(v_ticket)) is null,
    'second claim with the old read: nothing';
  assert public.desk_claim_notion_task_reset(v_ticket, v_token, pg_temp.task_rev(v_ticket)) is null,
    'second claim while live: nothing';
  -- The sync's Done still can't commit while the token is set.
  select count(*) into v_count from public.desk_complete_ticket_from_notion(
    v_ticket, (select updated_at from public.tickets where id = v_ticket), '2026-12-02 13:20Z', 'x');
  assert v_count = 0, 'claimed reset: no Done';

  -- A claim older than the lease (its request died) can be taken over.
  update public.ticket_notion_tasks set reset_claimed_at = now() - interval '11 minutes'
  where ticket_id = v_ticket;
  v_other := public.desk_claim_notion_task_reset(v_ticket, v_token, pg_temp.task_rev(v_ticket));
  assert v_other is not null and v_other <> v_token, 'expired claim: taken over';

  -- The dead holder's token no longer clears the marker; the new one does.
  update public.ticket_notion_tasks set notion_status = 'To do', reset_pending = null, reset_claimed_at = null
  where ticket_id = v_ticket and reset_pending = v_token;
  get diagnostics v_count = row_count;
  assert v_count = 0, 'old token: nothing cleared';
  update public.ticket_notion_tasks set notion_status = 'To do', reset_pending = null, reset_claimed_at = null
  where ticket_id = v_ticket and reset_pending = v_other;
  get diagnostics v_count = row_count;
  assert v_count = 1, 'current token: cleared';

  -- A marker that says Done with no reopen is claimed from a null read.
  update public.ticket_notion_tasks set notion_status = 'Done' where ticket_id = v_ticket;
  v_token := public.desk_claim_notion_task_reset(v_ticket, null, pg_temp.task_rev(v_ticket));
  assert v_token is not null, 'claim of a Done marker from a null read';
  -- A new reopen replaces the token and starts unclaimed.
  update public.ticket_notion_tasks set reset_pending = gen_random_uuid(), reset_claimed_at = null
  where ticket_id = v_ticket;
  assert public.desk_claim_notion_task_reset(v_ticket, v_token, pg_temp.task_rev(v_ticket)) is null,
    'claim with a token a newer reopen replaced: nothing';
end $$;

-- 12c. A poll that stalls after reading a Done marker can't reset the task
--      once someone else has reset it and Kyle's fresh Done was recorded:
--      the claim is fenced on the task revision it read (bumped by every
--      Done or reset write) and on the Ticket not being Done.
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000000f3'::uuid, '00000000-0000-0000-0000-00000000c001', null,
  'portal', 'open', 'Stale poll', 'stale');
insert into public.ticket_notion_tasks (ticket_id, organization_id, notion_task_id, notion_status)
values ('00000000-0000-0000-0000-0000000000f3'::uuid, '00000000-0000-0000-0000-00000000c001',
  'notion-task-stale', 'To do');
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f3'::uuid;
  v_poll_rev bigint;
  v_rev bigint;
  v_token uuid;
  v_count int;
begin
  -- The marker says Done on an unfinished Ticket (Kyle reopened it in the admin).
  update public.ticket_notion_tasks set notion_status = 'Done' where ticket_id = v_ticket;
  v_poll_rev := pg_temp.task_rev(v_ticket);
  assert v_poll_rev = 1, 'revision: a Done write bumps it';
  -- (The paused poll read the marker and revision here.)

  -- Another worker resets the task.
  v_token := public.desk_claim_notion_task_reset(v_ticket, null, v_poll_rev);
  assert v_token is not null, 'stale poll: the other worker claims';
  update public.ticket_notion_tasks set notion_status = 'To do', reset_pending = null, reset_claimed_at = null
  where ticket_id = v_ticket and reset_pending = v_token;
  v_rev := pg_temp.task_rev(v_ticket);
  assert v_rev > v_poll_rev, 'revision: claim and finish bump it';

  -- A later poll records Kyle's fresh Done.
  select count(*) into v_count from public.desk_complete_ticket_from_notion(
    v_ticket, (select updated_at from public.tickets where id = v_ticket), '2026-12-02 13:30Z', 'Done');
  assert v_count = 1, 'stale poll: fresh Done recorded';
  assert pg_temp.task_rev(v_ticket) > v_rev, 'revision: the fresh Done bumps it';

  -- The paused poll resumes with its old read: nothing.
  assert public.desk_claim_notion_task_reset(v_ticket, null, v_poll_rev) is null,
    'stale poll: old revision claims nothing';
  -- Even with the current revision, a Done Ticket's task is never reset.
  assert public.desk_claim_notion_task_reset(v_ticket, null, pg_temp.task_rev(v_ticket)) is null,
    'stale poll: a Done Ticket is never reset';
  -- Reopened in the admin (no reopen marker): the old read still claims nothing.
  update public.tickets set status = 'open', done_at = null where id = v_ticket;
  assert public.desk_claim_notion_task_reset(v_ticket, null, v_poll_rev) is null,
    'stale poll: old revision claims nothing after an admin reopen';
  assert (select notion_status from public.ticket_notion_tasks where ticket_id = v_ticket) = 'Done',
    'stale poll: the fresh Done marker stands';
  -- A direct write can't move the revision.
  update public.ticket_notion_tasks set task_revision = 0 where ticket_id = v_ticket;
  assert pg_temp.task_rev(v_ticket) > v_rev, 'revision: not settable';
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
    'public.desk_append_client_text(text, text, timestamptz, uuid, uuid, text)', 'execute'),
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
    'public.desk_open_text_ticket(text, text, timestamptz, uuid, text, text, timestamptz)', 'execute'),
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
    'public.desk_claim_notion_task_reset(uuid, uuid, bigint)', 'execute'),
    'authenticated cannot claim Notion resets';
  assert has_function_privilege('service_role',
    'public.desk_claim_notion_task_reset(uuid, uuid, bigint)', 'execute'),
    'service_role can claim Notion resets';
  assert not has_function_privilege('authenticated',
    'public.desk_authorize_client_text(uuid, uuid, text, timestamptz)', 'execute'),
    'authenticated cannot authorize client texts';
  assert has_function_privilege('service_role',
    'public.desk_authorize_client_text(uuid, uuid, text, timestamptz)', 'execute'),
    'service_role can authorize client texts';
  assert not has_function_privilege('authenticated', 'public.desk_claim_ticket_follow_up(uuid)', 'execute'),
    'authenticated cannot claim follow-ups';
  assert has_function_privilege('service_role', 'public.desk_claim_ticket_follow_up(uuid)', 'execute'),
    'service_role can claim follow-ups';
  assert not has_table_privilege('authenticated', 'public.ticket_follow_ups', 'select'),
    'authenticated cannot read follow-ups';
  assert not has_table_privilege('authenticated', 'public.outbound_client_texts', 'select'),
    'authenticated cannot read outbound texts';
  assert not has_table_privilege('anon', 'public.outbound_client_texts', 'select'),
    'anon cannot read outbound texts';
  assert not has_function_privilege('authenticated',
    'public.desk_ignore_unmatched_text_by_relay(text, text, timestamptz, uuid, timestamptz)', 'execute'),
    'authenticated cannot ignore unmatched texts by relay';
  assert has_function_privilege('service_role',
    'public.desk_ignore_unmatched_text_by_relay(text, text, timestamptz, uuid, timestamptz)', 'execute'),
    'service_role can ignore unmatched texts by relay';
end $$;

-- 13. Ticket numbers are database-assigned. A signed-in client inserting its
--    own Ticket (the member insert policy) can't choose the number: a
--    supplied one is overwritten, even one that would collide with the next
--    number, and later Tickets still get the next number in sequence.
insert into auth.users (id, email)
values ('00000000-0000-0000-0000-0000000000b1', 'jane@example.test');
insert into public.profiles (id, email, role)
values ('00000000-0000-0000-0000-0000000000b1', 'jane@example.test', 'client');
insert into public.organization_members (organization_id, user_id)
values ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000b1');

create temp table ticket_number_check (label text primary key, n bigint);
grant all on ticket_number_check to authenticated, service_role;

-- The number the sequence hands out next (failed inserts earlier in this
-- file used some, so it isn't max(number) + 1).
select case when is_called then last_value + 1 else last_value end as next_number
from public.tickets_number_seq \gset
insert into ticket_number_check values ('next', :next_number);

set role authenticated;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000b1","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';

-- Supplies the number the sequence will hand out next: the collision case.
with t as (
  insert into public.tickets (organization_id, created_by, title, description, number)
  values ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000b1',
    'Client picks a number', 'collide', :next_number)
  returning number
)
insert into ticket_number_check select 'colliding', number from t;

with t as (
  insert into public.tickets (organization_id, created_by, title, description, number)
  values ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000b1',
    'Client picks a big number', 'jump', 999999)
  returning number
)
insert into ticket_number_check select 'large', number from t;

with t as (
  insert into public.tickets (organization_id, created_by, title, description)
  values ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000b1',
    'Ordinary portal ticket', 'plain')
  returning number
)
insert into ticket_number_check select 'ordinary', number from t;

reset role;

-- And the service role (the desk's own inserts) can't choose one either.
set role service_role;
with t as (
  insert into public.tickets (organization_id, created_by, channel, title, description, number)
  values ('00000000-0000-0000-0000-00000000c001', null, 'text', 'Desk ticket', 'desk', 5)
  returning number
)
insert into ticket_number_check select 'desk', number from t;
reset role;

do $$
declare
  v_next bigint := (select n from ticket_number_check where label = 'next');
begin
  assert (select n from ticket_number_check where label = 'colliding') = v_next,
    'ticket number: a supplied colliding number is replaced by the next number';
  assert (select n from ticket_number_check where label = 'large') = v_next + 1,
    'ticket number: a supplied large number is ignored';
  assert (select n from ticket_number_check where label = 'ordinary') = v_next + 2,
    'ticket number: an ordinary insert gets the next number';
  assert (select n from ticket_number_check where label = 'desk') = v_next + 3,
    'ticket number: the service role gets the next number too';
  assert not exists (select 1 from public.tickets where number = 999999),
    'ticket number: no Ticket took the client-supplied number';
  assert not has_sequence_privilege('authenticated', 'public.tickets_number_seq', 'usage'),
    'authenticated has no privilege on the ticket number sequence';
  assert not has_sequence_privilege('anon', 'public.tickets_number_seq', 'update'),
    'anon cannot setval the ticket number sequence';
end $$;

-- 13b. A Ticket's number never changes, and no one but the owner's trigger
--      touches the sequence.
do $$
begin
  assert not has_column_privilege('authenticated', 'public.tickets', 'number', 'update'),
    'authenticated cannot update tickets.number';
  assert not has_column_privilege('service_role', 'public.tickets', 'number', 'update'),
    'service_role cannot update tickets.number';
  assert not has_column_privilege('anon', 'public.tickets', 'number', 'update'),
    'anon cannot update tickets.number';
  assert has_column_privilege('service_role', 'public.tickets', 'status', 'update'),
    'service_role can still update other columns';
  assert has_column_privilege('authenticated', 'public.tickets', 'priority', 'update'),
    'authenticated (admins, through RLS) can still update other columns';
  assert not has_sequence_privilege('service_role', 'public.tickets_number_seq', 'usage'),
    'service_role has no usage on the ticket number sequence';
  assert not has_sequence_privilege('service_role', 'public.tickets_number_seq', 'update'),
    'service_role cannot setval the ticket number sequence';
  assert not has_sequence_privilege('service_role', 'public.tickets_number_seq', 'select'),
    'service_role cannot read the ticket number sequence';
end $$;

set role service_role;
do $$
declare
  v_number bigint := (select number from public.tickets where id = '00000000-0000-0000-0000-0000000000f1');
begin
  begin
    update public.tickets set number = 999 where id = '00000000-0000-0000-0000-0000000000f1';
    assert false, 'service_role changing a number: expected an error';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform nextval('public.tickets_number_seq');
    assert false, 'service_role nextval: expected an error';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform setval('public.tickets_number_seq', 1);
    assert false, 'service_role setval: expected an error';
  exception when insufficient_privilege then
    null;
  end;
  -- Other columns still update.
  update public.tickets set priority = 'high' where id = '00000000-0000-0000-0000-0000000000f1';
  assert (select number from public.tickets where id = '00000000-0000-0000-0000-0000000000f1') = v_number,
    'number unchanged';
end $$;
reset role;

-- An admin through the signed-in connection (RLS allows admins to update).
set role authenticated;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1';
do $$
begin
  begin
    update public.tickets set number = 998 where id = '00000000-0000-0000-0000-0000000000f1';
    assert false, 'admin changing a number: expected an error';
  exception when insufficient_privilege then
    null;
  end;
  begin
    perform setval('public.tickets_number_seq', 1);
    assert false, 'authenticated setval: expected an error';
  exception when insufficient_privilege then
    null;
  end;
end $$;
reset role;

-- Even the owner (no privilege check) is stopped by the trigger.
do $$
begin
  begin
    update public.tickets set number = number + 1000 where id = '00000000-0000-0000-0000-0000000000f1';
    assert false, 'owner changing a number: expected an error';
  exception when insufficient_privilege then
    null;
  end;
end $$;

-- And inserts still get the next numbers in order.
select case when is_called then last_value + 1 else last_value end as next_after
from public.tickets_number_seq \gset
insert into ticket_number_check values ('next_after', :next_after);
set role service_role;
with t as (
  insert into public.tickets (organization_id, created_by, channel, title, description)
  values ('00000000-0000-0000-0000-00000000c001', null, 'text', 'After 1', 'x'),
         ('00000000-0000-0000-0000-00000000c001', null, 'text', 'After 2', 'x')
  returning title, number
)
insert into ticket_number_check select title, number from t;
reset role;
do $$
begin
  assert (select n from ticket_number_check where label = 'After 1')
      = (select n from ticket_number_check where label = 'next_after')
    and (select n from ticket_number_check where label = 'After 2')
      = (select n from ticket_number_check where label = 'next_after') + 1,
    'ticket number: inserts after the lockdown are sequential';
end $$;

-- 13c. Channel is the desk's to choose: a client connection's insert is
--      always 'portal'; the service role keeps what it sets.
set role authenticated;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000b1","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
with t as (
  insert into public.tickets (organization_id, created_by, channel, title, description)
  values ('00000000-0000-0000-0000-00000000c001', '00000000-0000-0000-0000-0000000000b1',
    'logged', 'Client picks logged', 'silence me')
  returning id
)
insert into ticket_number_check select 'channel:' || id::text, 0 from t;
insert into public.ticket_messages (ticket_id, organization_id, author_id, visibility, channel, body)
select substring(label from 9)::uuid, '00000000-0000-0000-0000-00000000c001',
  '00000000-0000-0000-0000-0000000000b1', 'public', 'text', 'Client picks text'
from ticket_number_check where label like 'channel:%';
reset role;
set role service_role;
insert into public.tickets (organization_id, created_by, channel, title, description)
values ('00000000-0000-0000-0000-00000000c001', null, 'logged', 'Desk logs one', 'desk');
reset role;
do $$
begin
  assert (select channel from public.tickets where title = 'Client picks logged') = 'portal',
    'client insert: channel forced to portal';
  assert (select channel from public.ticket_messages where body = 'Client picks text') = 'portal',
    'client message insert: channel forced to portal';
  assert (select channel from public.tickets where title = 'Desk logs one') = 'logged',
    'service role insert: channel kept';
end $$;

-- 14. A text arriving during an assignment. The desk looked the number up
--    (not saved), then an assignment took the per-number lock and saved
--    it. Recording the text waits for that lock, then sees the saved
--    number: 'matched', with nothing written, instead of a pending
--    Unmatched text the assignment already passed over. A second
--    connection (dblink) plays the webhook.
create extension if not exists dblink;
select set_config('desk_test.dsn', :'race_dsn', false) \g /dev/null
select pg_advisory_lock(hashtextextended('unmatched_texts:+14785550777', 0)) \g /dev/null
select dblink_connect('racer', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer', $q$
  select out_status from public.desk_record_unmatched_text(
    'SMrace1', '+14785550777', 'sent during the assignment', '2026-12-02 14:00Z')
$q$) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer') = 1, 'race: recording waits for the assignment''s lock';
end $$;
-- The assignment's save commits while it still holds the lock.
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c002', 'Racer', '+14785550777');
select pg_advisory_unlock(hashtextextended('unmatched_texts:+14785550777', 0)) \g /dev/null
do $$
declare
  v_status text;
begin
  select out_status into v_status from dblink_get_result('racer') as t(out_status text);
  assert v_status = 'matched', 'race: the text is matched after the assignment';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMrace1'),
    'race: nothing claimed';
  assert not exists (select 1 from public.unmatched_texts where provider_message_id = 'SMrace1'),
    'race: no Unmatched text left behind';
end $$;
select dblink_disconnect('racer') \g /dev/null

-- 15. A joined text racing an admin's save that moves its number to another
--    client. The save holds the number's row; the append waits on it, then
--    sees the number gone from Acme: 'rerouted', with nothing written to
--    Acme's Ticket.
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c001', 'Mover', '+14785550155');
begin;
delete from public.contact_phone_numbers where phone_e164 = '+14785550155';
select dblink_connect('racer2', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer2', $q$
  select out_status from public.desk_append_client_text(
    'SMrace2', '+14785550155', '2026-12-02 14:05Z', '00000000-0000-0000-0000-00000000c001'::uuid,
    '00000000-0000-0000-0000-0000000000f1'::uuid, 'Synthetic private text during a move')
$q$) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer2') = 1, 'move race: the append waits for the number''s row';
end $$;
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c002', 'Mover', '+14785550155');
commit;
do $$
declare
  v_status text;
begin
  select out_status into v_status from dblink_get_result('racer2') as t(out_status text);
  assert v_status = 'rerouted', 'move race: rerouted after the move';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMrace2'),
    'move race: nothing claimed';
  assert not exists (select 1 from public.ticket_messages where body = 'Synthetic private text during a move'),
    'move race: nothing written to the old client''s Ticket';
end $$;
select dblink_disconnect('racer2') \g /dev/null

-- 16. Authorizing a text to a Ticket's client: one call checks the Ticket's
--     client, the number that last texted about it, its owner, its texting
--     switch and STOP, and records the send.
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c001', 'Auth', '+14785550161');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000000f4'::uuid, '00000000-0000-0000-0000-00000000c001', null,
  'text', 'open', 'Authorize me', 'auth');
insert into public.inbound_texts (provider_message_id, from_number, received_at, ticket_id, opens_ticket)
values ('SMauth1', '+14785550161', '2026-12-02 15:00Z', '00000000-0000-0000-0000-0000000000f4', true);
set role service_role;
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f4'::uuid;
  v_acme uuid := '00000000-0000-0000-0000-00000000c001'::uuid;
  r record;
begin
  select * into r from public.desk_authorize_client_text(v_ticket, v_acme, 'reply', '2026-12-02 15:01Z');
  assert r.out_status = 'authorized', 'authorize: authorized';
  assert r.out_to_number = '+14785550161', 'authorize: the number that texted';
  assert (select to_number from public.outbound_client_texts where id = r.out_outbound_id) = '+14785550161',
    'authorize: the send is recorded';
  assert (select outcome from public.outbound_client_texts where id = r.out_outbound_id) = 'authorized',
    'authorize: recorded as authorized';

  select * into r from public.desk_authorize_client_text(
    v_ticket, '00000000-0000-0000-0000-00000000c002'::uuid, 'reply', '2026-12-02 15:01Z');
  assert r.out_status = 'wrong_client', 'authorize: another client''s Ticket';
  select * into r from public.desk_authorize_client_text(gen_random_uuid(), v_acme, 'reply', '2026-12-02 15:01Z');
  assert r.out_status = 'wrong_client', 'authorize: unknown Ticket';
  select * into r from public.desk_authorize_client_text(
    '00000000-0000-0000-0000-0000000000f3'::uuid, v_acme, 'reply', '2026-12-02 15:01Z');
  assert r.out_status = 'no_number', 'authorize: nobody texted about it';

  update public.contact_phone_numbers set texting_enabled = false where phone_e164 = '+14785550161';
  select * into r from public.desk_authorize_client_text(v_ticket, v_acme, 'done', '2026-12-02 15:02Z');
  assert r.out_status = 'texting_off', 'authorize: texting off';
  update public.contact_phone_numbers set texting_enabled = true where phone_e164 = '+14785550161';

  perform public.desk_record_text_keyword('SMauthstop', '+14785550161', '2026-12-02 15:03Z', 'STOP', false);
  select * into r from public.desk_authorize_client_text(v_ticket, v_acme, 'done', '2026-12-02 15:04Z');
  assert r.out_status = 'opted_out', 'authorize: opted out';
  perform public.desk_record_text_keyword('SMauthstart', '+14785550161', '2026-12-02 15:05Z', 'START', true);

  delete from public.contact_phone_numbers where phone_e164 = '+14785550161';
  select * into r from public.desk_authorize_client_text(v_ticket, v_acme, 'done', '2026-12-02 15:06Z');
  assert r.out_status = 'not_client_number', 'authorize: number removed';
  assert (select count(*) from public.outbound_client_texts where ticket_id = v_ticket) = 1,
    'authorize: only the authorized send is recorded';
end $$;
reset role;

-- 17. Authorization racing an admin's save that moves the number to
--     another client. The save (replace_contact_phones) holds the number's
--     lock; the authorization waits for it, then sees the number gone from
--     Acme: 'not_client_number', with nothing recorded, so the desk emails.
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c001', 'Auth', '+14785550161');
begin;
set local role service_role;
select * from public.replace_contact_phones('00000000-0000-0000-0000-00000000c001'::uuid,
  (select coalesce(jsonb_agg(jsonb_build_object('contact_name', contact_name, 'phone_e164', phone_e164)), '[]'::jsonb)
   from public.contact_phone_numbers
   where organization_id = '00000000-0000-0000-0000-00000000c001' and phone_e164 <> '+14785550161')) \g /dev/null
select dblink_connect('racer3', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer3', $q$
  select out_status from public.desk_authorize_client_text(
    '00000000-0000-0000-0000-0000000000f4'::uuid, '00000000-0000-0000-0000-00000000c001'::uuid,
    'reply', '2026-12-02 15:10Z')
$q$) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer3') = 1, 'send race: the authorization waits for the save''s number lock';
end $$;
-- The same save (one transaction) gives the number to Globex.
select * from public.replace_contact_phones('00000000-0000-0000-0000-00000000c002'::uuid,
  jsonb_build_array(jsonb_build_object('contact_name', 'Moved', 'phone_e164', '+14785550161'))) \g /dev/null
commit;
do $$
declare
  v_status text;
begin
  select out_status into v_status from dblink_get_result('racer3') as t(out_status text);
  assert v_status = 'not_client_number', 'send race: not authorized after the move';
  assert (select count(*) from public.outbound_client_texts
    where ticket_id = '00000000-0000-0000-0000-0000000000f4' and authorized_at = '2026-12-02 15:10Z') = 0,
    'send race: nothing recorded for the old client';
end $$;
select dblink_disconnect('racer3') \g /dev/null

-- 17b. The other order: the authorization holds the number's lock (its
--      transaction still open), and the admin's save waits for it.
update public.contact_phone_numbers set organization_id = '00000000-0000-0000-0000-00000000c001'
where phone_e164 = '+14785550161';
begin;
set local role service_role;
select * from public.desk_authorize_client_text('00000000-0000-0000-0000-0000000000f4'::uuid,
  '00000000-0000-0000-0000-00000000c001'::uuid, 'reply', '2026-12-02 15:20Z') \g /dev/null
select dblink_connect('racer4', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer4', $q$
  select count(*) from public.replace_contact_phones('00000000-0000-0000-0000-00000000c001'::uuid, '[]'::jsonb)
$q$) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer4') = 1, 'send race: the save waits for the authorization';
end $$;
commit;
do $$
declare
  v_count bigint;
begin
  select n into v_count from dblink_get_result('racer4') as t(n bigint);
  assert not exists (select 1 from public.contact_phone_numbers where phone_e164 = '+14785550161'),
    'send race: the save applies after the authorization';
end $$;
select dblink_disconnect('racer4') \g /dev/null

-- 18. Two texts close together, from two numbers of the same client: the
--     join decision is made again under the client's intake lock. The
--     first opens a Ticket; the second, whose read (made before) found
--     nothing, gets 'join' with that Ticket and writes nothing.
reset role;
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c003', 'Initech', 'initech'),
  ('00000000-0000-0000-0000-00000000c004', 'Hooli', 'hooli');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c003', 'Peter', '+14785550301'),
  ('00000000-0000-0000-0000-00000000c003', 'Joanna', '+14785550302'),
  ('00000000-0000-0000-0000-00000000c004', 'Gavin', '+14785550401'),
  ('00000000-0000-0000-0000-00000000c004', 'Monica', '+14785550402');
set role service_role;
do $$
declare
  r record;
  v_ticket uuid;
begin
  select * into r from public.desk_open_text_ticket(
    'SMrecheck1', '+14785550301', '2026-12-02 16:00Z',
    '00000000-0000-0000-0000-00000000c003', 'TPS cover sheet', 'TPS cover sheet', '2026-11-29 16:00Z');
  assert r.out_status = 'opened', 'join recheck: the first text opens, got ' || coalesce(r.out_status, 'null');
  v_ticket := (r.out_ticket ->> 'id')::uuid;

  select * into r from public.desk_open_text_ticket(
    'SMrecheck2', '+14785550302', '2026-12-02 16:00:01Z',
    '00000000-0000-0000-0000-00000000c003', 'Printer jam', 'Printer jam', '2026-11-29 16:00:01Z');
  assert r.out_status = 'join', 'join recheck: the second text joins';
  assert (r.out_ticket ->> 'id')::uuid = v_ticket, 'join recheck: the Ticket the first text opened';
  assert r.out_ticket -> 'organizations' ->> 'name' = 'Initech', 'join recheck: with the client''s name';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMrecheck2'),
    'join recheck: nothing claimed';
  assert (select count(*) from public.tickets where organization_id = '00000000-0000-0000-0000-00000000c003') = 1,
    'join recheck: one Ticket';

  -- A Ticket older than the join window doesn't count.
  select * into r from public.desk_open_text_ticket(
    'SMrecheck3', '+14785550302', '2026-12-06 16:00Z',
    '00000000-0000-0000-0000-00000000c003', 'Stapler', 'Stapler', '2026-12-03 16:00:01Z');
  assert r.out_status = 'opened', 'join recheck: an older Ticket is not joined';
end $$;
reset role;

-- 18b. The race itself: the first text's transaction is still open (it
--      holds the client's intake lock); the second, from another of the
--      client's numbers, waits for it and then joins.
begin;
set local role service_role;
select out_status from public.desk_open_text_ticket(
  'SMjoinrace1', '+14785550401', '2026-12-02 16:10Z',
  '00000000-0000-0000-0000-00000000c004', 'Box design', 'Box design', '2026-11-29 16:10Z') \g /dev/null
select dblink_connect('racer5', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer5', $q$
  select out_status, (out_ticket ->> 'title') from public.desk_open_text_ticket(
    'SMjoinrace2', '+14785550402', '2026-12-02 16:10:01Z',
    '00000000-0000-0000-0000-00000000c004'::uuid, 'Compression', 'Compression', '2026-11-29 16:10:01Z')
$q$) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer5') = 1, 'join race: the second text waits for the client''s intake lock';
end $$;
commit;
do $$
declare
  v_status text;
  v_title text;
begin
  select s, t into v_status, v_title from dblink_get_result('racer5') as x(s text, t text);
  assert v_status = 'join' and v_title = 'Box design', 'join race: the second text joins the first''s Ticket';
  assert (select count(*) from public.tickets where organization_id = '00000000-0000-0000-0000-00000000c004') = 1,
    'join race: one Ticket';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMjoinrace2'),
    'join race: nothing claimed for the joined text';
end $$;
select dblink_disconnect('racer5') \g /dev/null

-- 19. Re-checking an authorized text right before the send, under the
--     number's lock: 'confirmed' makes the row a short 'sending'
--     reservation; anything that changed since the authorization revokes
--     it (the desk emails), and a row is confirmed only once.
create temp table outbound_check (label text primary key, id uuid);
grant all on outbound_check to service_role;
set role service_role;
do $$
declare
  v_ticket uuid := (select ticket_id from public.inbound_texts where provider_message_id = 'SMrecheck1');
  v_initech uuid := '00000000-0000-0000-0000-00000000c003'::uuid;
  r record;
  v_id uuid;
begin
  select * into r from public.desk_authorize_client_text(v_ticket, v_initech, 'reply', '2026-12-02 16:20Z');
  assert r.out_status = 'authorized', 'confirm: authorized first';
  v_id := r.out_outbound_id;

  select * into r from public.desk_confirm_client_text(v_id, '00000000-0000-0000-0000-00000000c002'::uuid);
  assert r.out_status = 'wrong_client' and r.out_to_number is null, 'confirm: another client';
  assert (select outcome from public.outbound_client_texts where id = v_id) = 'authorized',
    'confirm: another client''s call leaves the row alone';
  select * into r from public.desk_confirm_client_text(gen_random_uuid(), v_initech);
  assert r.out_status = 'wrong_client', 'confirm: unknown authorization';

  select * into r from public.desk_confirm_client_text(v_id, v_initech);
  assert r.out_status = 'confirmed' and r.out_to_number = '+14785550301', 'confirm: confirmed';
  assert (select outcome = 'sending' and sending_at is not null from public.outbound_client_texts where id = v_id),
    'confirm: the row is the sending reservation';
  select * into r from public.desk_confirm_client_text(v_id, v_initech);
  assert r.out_status = 'wrong_client', 'confirm: only once';
  insert into outbound_check values ('sending', v_id);

  -- Texting turned off since the authorization: revoked.
  select * into r from public.desk_authorize_client_text(v_ticket, v_initech, 'done', '2026-12-02 16:21Z');
  v_id := r.out_outbound_id;
  update public.contact_phone_numbers set texting_enabled = false where phone_e164 = '+14785550301';
  select * into r from public.desk_confirm_client_text(v_id, v_initech);
  assert r.out_status = 'texting_off' and r.out_to_number is null, 'confirm: texting turned off';
  assert (select outcome = 'revoked' and sending_at is null from public.outbound_client_texts where id = v_id),
    'confirm: revoked';
  update public.contact_phone_numbers set texting_enabled = true where phone_e164 = '+14785550301';

  -- STOP since the authorization: revoked.
  select * into r from public.desk_authorize_client_text(v_ticket, v_initech, 'done', '2026-12-02 16:22Z');
  v_id := r.out_outbound_id;
  perform public.desk_record_text_keyword('SMconfirmstop', '+14785550301', '2026-12-02 16:22:30Z', 'STOP', false);
  select * into r from public.desk_confirm_client_text(v_id, v_initech);
  assert r.out_status = 'opted_out', 'confirm: opted out';
  perform public.desk_record_text_keyword('SMconfirmstart', '+14785550301', '2026-12-02 16:23Z', 'START', true);

  -- Moved to another client since the authorization: revoked.
  select * into r from public.desk_authorize_client_text(v_ticket, v_initech, 'reply', '2026-12-02 16:24Z');
  v_id := r.out_outbound_id;
  update public.contact_phone_numbers set organization_id = '00000000-0000-0000-0000-00000000c002'
  where phone_e164 = '+14785550301';
  select * into r from public.desk_confirm_client_text(v_id, v_initech);
  assert r.out_status = 'not_client_number', 'confirm: number moved';
  update public.contact_phone_numbers set organization_id = v_initech where phone_e164 = '+14785550301';
end $$;

-- 19b. While the reservation is live, a save can't remove that number or
--      turn its texting off (55006, the admin saves again); other edits
--      go through. Once it's older than 60 seconds, or the result is
--      recorded, the save goes through.
do $$
declare
  v_initech uuid := '00000000-0000-0000-0000-00000000c003'::uuid;
  v_keep jsonb := jsonb_build_object('contact_name', 'Joanna', 'phone_e164', '+14785550302');
begin
  begin
    perform public.replace_contact_phones(v_initech, jsonb_build_array(v_keep));
    assert false, 'reservation: removing the number must fail';
  exception when sqlstate '55006' then null;
  end;
  begin
    perform public.replace_contact_phones(v_initech, jsonb_build_array(v_keep,
      jsonb_build_object('contact_name', 'Peter', 'phone_e164', '+14785550301', 'texting_enabled', false)));
    assert false, 'reservation: turning texting off must fail';
  exception when sqlstate '55006' then null;
  end;
  assert (select texting_enabled from public.contact_phone_numbers where phone_e164 = '+14785550301'),
    'reservation: the number is unchanged';

  perform public.replace_contact_phones(v_initech, jsonb_build_array(v_keep,
    jsonb_build_object('contact_name', 'Peter G', 'phone_e164', '+14785550301', 'texting_enabled', true)));
  assert (select contact_name from public.contact_phone_numbers where phone_e164 = '+14785550301') = 'Peter G',
    'reservation: a rename goes through';

  update public.outbound_client_texts set sending_at = now() - interval '61 seconds'
  where id = (select id from outbound_check where label = 'sending');
  perform public.replace_contact_phones(v_initech, jsonb_build_array(v_keep,
    jsonb_build_object('contact_name', 'Peter G', 'phone_e164', '+14785550301', 'texting_enabled', false)));
  assert not (select texting_enabled from public.contact_phone_numbers where phone_e164 = '+14785550301'),
    'reservation: expired, texting off goes through';

  update public.outbound_client_texts set outcome = 'sent', sending_at = now()
  where id = (select id from outbound_check where label = 'sending');
  perform public.replace_contact_phones(v_initech, jsonb_build_array(v_keep));
  assert not exists (select 1 from public.contact_phone_numbers where phone_e164 = '+14785550301'),
    'reservation: once recorded, the number can be removed';
end $$;
reset role;

-- 20. A reopen while a Notion reset claim is live keeps the holder's token
--     and claim and asks for the reset again; finishing then leaves the
--     marker pending under a new, unclaimed token ('again'), so a stalled
--     holder's PATCH can't land after a later Done. A finish with a token
--     no longer the task's is 'stale'.
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000000f6'::uuid, '00000000-0000-0000-0000-00000000c001', null,
  'portal', 'open', 'Reset again', 'again');
insert into public.ticket_notion_tasks (ticket_id, organization_id, notion_task_id, notion_status)
values ('00000000-0000-0000-0000-0000000000f6'::uuid, '00000000-0000-0000-0000-00000000c001',
  'notion-task-again', 'Done');
set role service_role;
do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000000f6'::uuid;
  v_first uuid;
  v_token uuid;
  v_next uuid;
  t record;
begin
  perform public.desk_mark_notion_task_reset(v_ticket);
  select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
  assert t.reset_pending is not null and t.reset_claimed_at is null and not t.reset_requested_again,
    'mark: pending under a fresh token';
  v_first := t.reset_pending;

  -- With no live claim, a second reopen just replaces the token.
  perform public.desk_mark_notion_task_reset(v_ticket);
  assert (select reset_pending from public.ticket_notion_tasks where ticket_id = v_ticket) <> v_first,
    'mark: unclaimed, a new token';

  v_token := public.desk_claim_notion_task_reset(v_ticket,
    (select reset_pending from public.ticket_notion_tasks where ticket_id = v_ticket), pg_temp.task_rev(v_ticket));
  assert v_token is not null, 'mark: claimed';

  -- The reopen while the claim is live keeps it.
  perform public.desk_mark_notion_task_reset(v_ticket);
  select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
  assert t.reset_pending = v_token and t.reset_claimed_at is not null and t.reset_requested_again,
    'mark during a live claim: the holder''s token and claim stay, the reset is asked for again';
  assert public.desk_claim_notion_task_reset(v_ticket, v_token, pg_temp.task_rev(v_ticket)) is null,
    'mark during a live claim: nobody else can claim';

  assert public.desk_finish_notion_task_reset(v_ticket, v_token) = 'again', 'finish: again';
  select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
  assert t.reset_pending is not null and t.reset_pending <> v_token and t.reset_claimed_at is null
    and not t.reset_requested_again and t.notion_status = 'To do',
    'finish again: pending under a new, unclaimed token';
  assert public.desk_finish_notion_task_reset(v_ticket, v_token) = 'stale', 'finish: the old token is stale';

  v_next := public.desk_claim_notion_task_reset(v_ticket, t.reset_pending, pg_temp.task_rev(v_ticket));
  assert v_next is not null, 'the reset runs once more';
  assert public.desk_finish_notion_task_reset(v_ticket, v_next) = 'finished', 'finish: finished';
  select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
  assert t.reset_pending is null and t.reset_claimed_at is null and t.notion_status = 'To do',
    'finished: marker cleared';

  -- An expired claim isn't kept: the reopen replaces the token.
  update public.ticket_notion_tasks set reset_pending = v_first, reset_claimed_at = now() - interval '11 minutes'
  where ticket_id = v_ticket;
  perform public.desk_mark_notion_task_reset(v_ticket);
  select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
  assert t.reset_pending <> v_first and t.reset_claimed_at is null and not t.reset_requested_again,
    'mark after an expired claim: a new, unclaimed token';
end $$;
reset role;

-- 21. Grants for the functions this round added.
do $$
begin
  assert not has_function_privilege('authenticated', 'public.desk_confirm_client_text(uuid, uuid)', 'execute'),
    'grants: confirm is not for signed-in users';
  assert not has_function_privilege('anon', 'public.desk_confirm_client_text(uuid, uuid)', 'execute'),
    'grants: confirm is not for anon';
  assert has_function_privilege('service_role', 'public.desk_confirm_client_text(uuid, uuid)', 'execute'),
    'grants: the desk can confirm';
  assert not has_function_privilege('authenticated', 'public.desk_mark_notion_task_reset(uuid)', 'execute'),
    'grants: mark is not for signed-in users';
  assert has_function_privilege('service_role', 'public.desk_mark_notion_task_reset(uuid)', 'execute'),
    'grants: the desk can mark';
  assert not has_function_privilege('authenticated', 'public.desk_finish_notion_task_reset(uuid, uuid)', 'execute'),
    'grants: finish is not for signed-in users';
  assert has_function_privilege('service_role', 'public.desk_finish_notion_task_reset(uuid, uuid)', 'execute'),
    'grants: the desk can finish';
end $$;

-- 22. A portal member's message must name a Ticket of the organization it
--     says it's for: another client's ticket_id is refused by RLS.
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000000f7'::uuid, '00000000-0000-0000-0000-00000000c002', null,
  'portal', 'open', 'Globex private', 'theirs');
set role authenticated;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000b1","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
do $$
begin
  begin
    insert into public.ticket_messages (ticket_id, organization_id, author_id, visibility, body)
    values ('00000000-0000-0000-0000-0000000000f7', '00000000-0000-0000-0000-00000000c001',
      '00000000-0000-0000-0000-0000000000b1', 'public', 'Into another client''s Ticket');
    assert false, 'message policy: another client''s Ticket must be refused';
  exception when insufficient_privilege then null;
  end;
  insert into public.ticket_messages (ticket_id, organization_id, author_id, visibility, body)
  values ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-00000000c001',
    '00000000-0000-0000-0000-0000000000b1', 'public', 'Into my own Ticket');
end $$;
reset role;
do $$
begin
  assert not exists (select 1 from public.ticket_messages where body = 'Into another client''s Ticket'),
    'message policy: nothing written to another client''s Ticket';
  assert exists (select 1 from public.ticket_messages where body = 'Into my own Ticket'),
    'message policy: a message on the member''s own Ticket goes through';
end $$;

-- 23. A follow-up's triage is an object (summary and flags) or nothing.
do $$
begin
  begin
    insert into public.ticket_follow_ups (ticket_id, kind, triage)
    values ('00000000-0000-0000-0000-0000000000f6', 'assignment', '["urgent"]');
    assert false, 'follow-up triage: an array must be refused';
  exception when check_violation then null;
  end;
  -- The insert trigger already recorded one for this Portal Ticket.
  delete from public.ticket_follow_ups where ticket_id = '00000000-0000-0000-0000-0000000000f6';
  insert into public.ticket_follow_ups (ticket_id, kind, triage)
  values ('00000000-0000-0000-0000-0000000000f6', 'assignment', '{"summary": null, "flags": ["urgent"]}');
end $$;

-- 24. A Notion task create claim is service-role only, one per Ticket.
do $$
begin
  assert not has_table_privilege('authenticated', 'public.ticket_notion_task_creates', 'select'),
    'authenticated cannot select ticket_notion_task_creates';
  assert not has_table_privilege('anon', 'public.ticket_notion_task_creates', 'select'),
    'anon cannot select ticket_notion_task_creates';
  assert has_table_privilege('service_role', 'public.ticket_notion_task_creates', 'insert'),
    'service_role can claim a Notion task create';
end $$;
set role service_role;
do $$
begin
  insert into public.ticket_notion_task_creates (ticket_id) values ('00000000-0000-0000-0000-0000000000f6');
  begin
    insert into public.ticket_notion_task_creates (ticket_id) values ('00000000-0000-0000-0000-0000000000f6');
    assert false, 'notion create claim: a second claim must be refused';
  exception when unique_violation then null;
  end;
end $$;
reset role;

-- 25. A pending Relay alert is routable; a finished one with no SID isn't.
--     The reply log accepts the unconfirmed_alert rejection.
set role service_role;
do $$
declare
  v_pending uuid;
begin
  insert into public.relay_alerts (ticket_id, body, sent_at, pending)
  values ('00000000-0000-0000-0000-0000000000f6', '[#x] pending', '2030-01-01 10:00Z', true)
  returning id into v_pending;
  assert (select pending from public.relay_alerts
          where (provider_message_id is not null or pending) and sent_at >= '2030-01-01'
          order by sent_at desc limit 1),
    'relay alert: a pending alert is the latest routable one';
  update public.relay_alerts set pending = false, provider_message_id = null where id = v_pending;
  assert not exists (select 1 from public.relay_alerts
          where (provider_message_id is not null or pending) and sent_at >= '2030-01-01'),
    'relay alert: a finished alert with no SID is not routable';
  insert into public.relay_replies (provider_message_id, body, outcome, reason)
  values ('SMunconfirmed', 'On it', 'rejected', 'unconfirmed_alert');
end $$;
reset role;

-- 26. Inbox intake (desk_receive_client_text): a client text joins the
--     client's most recently active Open or Waiting-on-client Ticket, never
--     a Done one, and is otherwise a Pending text in the client's one
--     conversation, grouped with its other pending texts. The claim and
--     every row commit together; a retry writes nothing.
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c005', 'Pied Piper', 'pied-piper'),
  ('00000000-0000-0000-0000-00000000c006', 'Hooli XYZ', 'hooli-xyz');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c005', 'Richard', '+14785550501'),
  ('00000000-0000-0000-0000-00000000c005', 'Jared', '+14785550502'),
  ('00000000-0000-0000-0000-00000000c006', 'Big Head', '+14785550601'),
  ('00000000-0000-0000-0000-00000000c006', 'Gilfoyle', '+14785550602');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description, done_at, last_activity_at)
values
  ('00000000-0000-0000-0000-0000000000e1'::uuid, '00000000-0000-0000-0000-00000000c005', null,
    'text', 'done', 'Old work', 'done', '2026-12-04 09:00Z', '2026-12-04 09:00Z');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c005'::uuid;
  r record;
  v_group uuid;
  v_waiting uuid := '00000000-0000-0000-0000-0000000000e2'::uuid;
begin
  -- A Done Ticket, however recent, is never joined: the text is pending.
  select * into r from public.desk_receive_client_text(
    'SMinbox1', '+14785550501', '+14787775799', '2026-12-04 10:00Z', v_org, 'got it, thanks');
  assert r.out_status = 'pending', 'inbox: pending, got ' || coalesce(r.out_status, 'null');
  assert r.out_ticket is null and r.out_message_id is null, 'inbox: pending has no Ticket';
  v_group := r.out_pending_group_id;
  assert v_group is not null, 'inbox: pending has a group';
  assert (select status from public.tickets where id = '00000000-0000-0000-0000-0000000000e1') = 'done',
    'inbox: Done stays Done';
  assert not exists (select 1 from public.ticket_messages where body = 'got it, thanks'),
    'inbox: no Ticket message for a pending text';
  assert (select conversation_message_id from public.inbound_texts where provider_message_id = 'SMinbox1')
    = r.out_conversation_message_id, 'inbox: claim links its conversation message';
  assert (select pending_state from public.text_conversation_messages where id = r.out_conversation_message_id)
    = 'pending', 'inbox: pending state';
  assert (select to_number from public.text_conversation_messages where id = r.out_conversation_message_id)
    = '+14787775799', 'inbox: to number saved';

  -- A retry writes nothing.
  select * into r from public.desk_receive_client_text(
    'SMinbox1', '+14785550501', '+14787775799', '2026-12-04 10:00:05Z', v_org, 'got it, thanks');
  assert r.out_status = 'duplicate', 'inbox retry: duplicate';
  assert (select count(*) from public.text_conversation_messages where organization_id = v_org) = 1,
    'inbox retry: one conversation message';

  -- Another of the client's numbers: same conversation, same pending group.
  select * into r from public.desk_receive_client_text(
    'SMinbox2', '+14785550502', null, '2026-12-04 10:01Z', v_org, 'also, call me');
  assert r.out_status = 'pending' and r.out_pending_group_id = v_group, 'inbox: grouped with the pending text';
  assert (select count(*) from public.text_conversations where organization_id = v_org) = 1,
    'inbox: one conversation per client';
  assert (select last_message_at from public.text_conversations where organization_id = v_org)
    = '2026-12-04 10:01Z', 'inbox: conversation last message time';

  -- A number not saved to this client is rerouted, writing nothing.
  select * into r from public.desk_receive_client_text(
    'SMinbox3', '+14785550601', null, '2026-12-04 10:02Z', v_org, 'wrong client');
  assert r.out_status = 'rerouted', 'inbox: rerouted';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMinbox3'),
    'inbox rerouted: nothing claimed';

  -- A Waiting-on-client Ticket is joined and goes back to Open.
  insert into public.tickets (id, organization_id, created_by, channel, status, title, description, last_activity_at)
  values (v_waiting, v_org, null, 'portal', 'waiting_on_client', 'Logo', 'logo', '2026-12-03 09:00Z');
  select * into r from public.desk_receive_client_text(
    'SMinbox4', '+14785550501', null, '2026-12-04 10:03Z', v_org, 'here is the logo');
  assert r.out_status = 'joined', 'inbox: joined, got ' || coalesce(r.out_status, 'null');
  assert (r.out_ticket ->> 'id')::uuid = v_waiting, 'inbox: joined the Waiting Ticket';
  assert r.out_ticket -> 'organizations' ->> 'name' = 'Pied Piper', 'inbox: with the client''s name';
  assert r.out_previous_status = 'waiting_on_client', 'inbox: previous status';
  assert (select status from public.tickets where id = v_waiting) = 'open', 'inbox: Waiting back to Open';
  assert (select last_activity_at from public.tickets where id = v_waiting) = '2026-12-04 10:03Z',
    'inbox: last activity bumped';
  assert (select ticket_message_id from public.text_conversation_messages where id = r.out_conversation_message_id)
    = r.out_message_id, 'inbox: conversation message links the Ticket message';
  assert (select pending_state from public.text_conversation_messages where id = r.out_conversation_message_id)
    is null, 'inbox: a joined text is not pending';
  assert (select message_id from public.inbound_texts where provider_message_id = 'SMinbox4') = r.out_message_id,
    'inbox: claim links its Ticket message';
  assert (select channel from public.ticket_messages where id = r.out_message_id) = 'text',
    'inbox: joined message is a text';
end $$;
reset role;

-- 26b. Grants: only the service role runs the intake; admins may read the
--      conversation tables, clients may not.
do $$
begin
  assert not has_function_privilege('authenticated',
    'public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)', 'execute'),
    'authenticated cannot receive client texts';
  assert not has_function_privilege('anon',
    'public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)', 'execute'),
    'anon cannot receive client texts';
  assert has_function_privilege('service_role',
    'public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)', 'execute'),
    'service_role can receive client texts';
  assert not has_table_privilege('anon', 'public.text_conversation_messages', 'select'),
    'anon cannot select conversation messages';
  assert not has_table_privilege('authenticated', 'public.text_conversation_messages', 'insert'),
    'authenticated cannot insert conversation messages';
  assert not has_table_privilege('authenticated', 'public.text_conversations', 'update'),
    'authenticated cannot update conversations';
end $$;

-- A signed-in client (not an admin) reads no conversation rows.
insert into auth.users (id, email)
values ('00000000-0000-0000-0000-0000000000b5', 'richard@example.test');
insert into public.profiles (id, email, role)
values ('00000000-0000-0000-0000-0000000000b5', 'richard@example.test', 'client');
insert into public.organization_members (organization_id, user_id)
values ('00000000-0000-0000-0000-00000000c005', '00000000-0000-0000-0000-0000000000b5');
begin;
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-0000-0000-0000000000b5", "role": "authenticated"}', true) \g /dev/null
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b5', true) \g /dev/null
do $$
begin
  assert (select count(*) from public.text_conversation_messages) = 0, 'client: no conversation messages';
  assert (select count(*) from public.text_conversations) = 0, 'client: no conversations';
end $$;
commit;
begin;
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-0000-0000-0000000000a1", "role": "authenticated"}', true) \g /dev/null
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true) \g /dev/null
do $$
begin
  assert (select count(*) from public.text_conversation_messages
          where organization_id = '00000000-0000-0000-0000-00000000c005') = 3, 'admin: reads the conversation';
end $$;
commit;

-- A Relay alert can be about a Pending text, and the reply log accepts
-- the pending_text rejection.
set role service_role;
do $$
begin
  insert into public.relay_alerts (conversation_message_id, body, sent_at, pending)
  select id, '[Pied Piper] got it', '2026-12-04 10:00Z', false
  from public.text_conversation_messages where provider_message_id = 'SMinbox1';
  begin
    insert into public.relay_alerts (body, sent_at) values ('no subject', '2026-12-04 10:00Z');
    assert false, 'relay alert: a subject is required';
  exception when check_violation then null;
  end;
  insert into public.relay_replies (provider_message_id, body, outcome, reason)
  values ('SMpendingtext', 'You''re welcome', 'rejected', 'pending_text');
end $$;
reset role;

-- Wait (at most 5 seconds) until the given backend is blocked by this one:
-- proof it waits on a lock this transaction holds, not just that it is slow.
create or replace function public.desk_test_wait_blocked_by_me(p_pid int, p_what text)
returns void
language plpgsql
as $$
begin
  for _ in 1..100 loop
    if pg_backend_pid() = any (pg_blocking_pids(p_pid)) then
      return;
    end if;
    perform pg_sleep(0.05);
  end loop;
  raise exception 'not blocked by this transaction: %', p_what;
end;
$$;

-- 26c. The race: the first text's transaction is still open (it holds the
--      client's intake lock, as a pending text). A second text from another
--      of the client's numbers waits for it, then lands in the same group.
begin;
set local role service_role;
select out_status from public.desk_receive_client_text(
  'SMinboxrace1', '+14785550601', null, '2026-12-04 11:00Z',
  '00000000-0000-0000-0000-00000000c006', 'first') \g /dev/null
select dblink_connect('racer6', current_setting('desk_test.dsn')) \g /dev/null
select set_config('desk_test.racer6_pid',
  (select pid::text from dblink('racer6', 'select pg_backend_pid()') as x(pid int)), false) \g /dev/null
select dblink_send_query('racer6', $q$
  select out_status, out_pending_group_id from public.desk_receive_client_text(
    'SMinboxrace2', '+14785550602', null, '2026-12-04 11:00:01Z',
    '00000000-0000-0000-0000-00000000c006'::uuid, 'second')
$q$) \g /dev/null
select public.desk_test_wait_blocked_by_me(current_setting('desk_test.racer6_pid')::int,
  'inbox race: the second text waits for the client''s intake lock') \g /dev/null
commit;
do $$
declare
  v_status text;
  v_group uuid;
begin
  select s, g into v_status, v_group from dblink_get_result('racer6') as x(s text, g uuid);
  assert v_status = 'pending', 'inbox race: the second text is pending';
  assert v_group = (select pending_group_id from public.text_conversation_messages
                    where provider_message_id = 'SMinboxrace1'), 'inbox race: one pending group';
  assert (select count(*) from public.text_conversations
          where organization_id = '00000000-0000-0000-0000-00000000c006') = 1, 'inbox race: one conversation';
end $$;
select dblink_disconnect('racer6') \g /dev/null


-- 27. Inbox quick replies (#187): Kyle's reply goes to the number that last
--     texted, is claimed once per request ID, and when sent marks the
--     client's Pending texts up to it answered. Not-sent claims are removed.
--     No reply needed archives a pending group once.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c006'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_request uuid := '00000000-0000-0000-0000-0000000001a1'::uuid;
  r record;
  v_reply uuid;
  v_group uuid;
begin
  select * into r from public.desk_start_conversation_reply(
    v_org, v_request, 'Looking now', v_kyle, '2026-12-04 11:05Z');
  assert r.out_status = 'claimed', 'reply: claimed, got ' || coalesce(r.out_status, 'null');
  assert r.out_to_number = '+14785550602', 'reply: to the number that last texted';
  v_reply := r.out_conversation_message_id;
  assert (select direction from public.text_conversation_messages where id = v_reply) = 'out',
    'reply: an outbound conversation text';
  assert (select author_id from public.text_conversation_messages where id = v_reply) = v_kyle,
    'reply: Kyle is the author';

  -- A double-submit claims nothing new.
  select * into r from public.desk_start_conversation_reply(
    v_org, v_request, 'Looking now', v_kyle, '2026-12-04 11:05:01Z');
  assert r.out_status = 'duplicate' and r.out_conversation_message_id = v_reply, 'reply retry: duplicate';
  assert (select count(*) from public.text_conversation_messages
          where organization_id = v_org and direction = 'out') = 1, 'reply retry: one outbound text';

  perform public.desk_finish_conversation_reply(v_reply, 'sent', 'SMreply1', '2026-12-04 11:05:02Z');
  assert (select provider_message_id from public.text_conversation_messages where id = v_reply) = 'SMreply1',
    'reply: MessageSid saved';
  assert (select delivery_status from public.text_conversation_messages where id = v_reply) = 'queued',
    'reply: queued';
  assert not exists (select 1 from public.text_conversation_messages
                     where organization_id = v_org and pending_state = 'pending'), 'reply: pending answered';
  assert (select count(*) from public.text_conversation_messages
          where organization_id = v_org and pending_state = 'answered') = 2, 'reply: the group is answered';
  assert (select last_message_at from public.text_conversations where organization_id = v_org)
    = '2026-12-04 11:05Z', 'reply: conversation last message time';

  -- A reply that wasn't sent is removed; the request can try again.
  select * into r from public.desk_start_conversation_reply(
    v_org, '00000000-0000-0000-0000-0000000001a2'::uuid, 'again', v_kyle, '2026-12-04 11:06Z');
  assert r.out_status = 'claimed', 'reply 2: claimed';
  perform public.desk_finish_conversation_reply(r.out_conversation_message_id, 'not_sent', null, '2026-12-04 11:06Z');
  assert not exists (select 1 from public.text_conversation_messages where id = r.out_conversation_message_id),
    'reply not sent: claim removed';

  -- A client with no texts has nobody to reply to.
  select * into r from public.desk_start_conversation_reply(
    '00000000-0000-0000-0000-00000000c002'::uuid, '00000000-0000-0000-0000-0000000001a3'::uuid,
    'hi', v_kyle, '2026-12-04 11:07Z');
  assert r.out_status = 'no_number', 'reply: no number';

  -- No reply needed.
  select * into r from public.desk_receive_client_text(
    'SMinboxdismiss1', '+14785550601', null, '2026-12-04 11:10Z', v_org, 'thanks!');
  v_group := r.out_pending_group_id;
  assert public.desk_archive_pending_group(v_org, v_group) = 'archived', 'dismiss: archived';
  assert public.desk_archive_pending_group(v_org, v_group) = 'already_handled', 'dismiss again: already handled';
  assert public.desk_archive_pending_group('00000000-0000-0000-0000-00000000c005'::uuid, v_group) = 'not_found',
    'dismiss: another client''s group is not found';
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMinboxdismiss1')
    = 'archived', 'dismiss: archived state';
end $$;
reset role;

-- 27b. Opted-out and texting-off numbers get no reply.
update public.contact_phone_numbers set texting_enabled = false where phone_e164 = '+14785550601';
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c006'::uuid;
  r record;
begin
  select * into r from public.desk_start_conversation_reply(
    v_org, '00000000-0000-0000-0000-0000000001a4'::uuid, 'hi', '00000000-0000-0000-0000-0000000000a1'::uuid,
    '2026-12-04 11:11Z');
  assert r.out_status = 'texting_off', 'reply: texting off, got ' || coalesce(r.out_status, 'null');
  perform public.desk_record_text_keyword('SMstopreply', '+14785550601', '2026-12-04 11:12Z', 'STOP', false);
end $$;
reset role;
update public.contact_phone_numbers set texting_enabled = true where phone_e164 = '+14785550601';
set role service_role;
do $$
declare
  r record;
begin
  select * into r from public.desk_start_conversation_reply(
    '00000000-0000-0000-0000-00000000c006'::uuid, '00000000-0000-0000-0000-0000000001a5'::uuid, 'hi',
    '00000000-0000-0000-0000-0000000000a1'::uuid, '2026-12-04 11:13Z');
  assert r.out_status = 'opted_out', 'reply: opted out, got ' || coalesce(r.out_status, 'null');
  assert not exists (select 1 from public.text_conversation_messages
                     where body = 'hi' and organization_id = '00000000-0000-0000-0000-00000000c006'),
    'reply refused: nothing saved';
end $$;
reset role;

do $$
begin
  assert not has_function_privilege('authenticated',
    'public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz)', 'execute'),
    'authenticated cannot start replies';
  assert not has_function_privilege('authenticated',
    'public.desk_finish_conversation_reply(uuid, text, text, timestamptz)', 'execute'),
    'authenticated cannot finish replies';
  assert not has_function_privilege('authenticated',
    'public.desk_archive_pending_group(uuid, uuid)', 'execute'),
    'authenticated cannot archive pending texts';
  assert has_function_privilege('service_role',
    'public.desk_archive_pending_group(uuid, uuid)', 'execute'),
    'service_role can archive pending texts';
end $$;

-- 28. Unmatched assignment to the Inbox
--     (desk_assign_unmatched_texts_to_conversation): the number is saved
--     and every held text from it becomes a Pending text in the client's
--     conversation, in the client's current pending group. No Ticket and no
--     follow-up; a repeat changes nothing; a number another client has is
--     refused with nothing written.
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c007', 'Initrode', 'initrode');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c007', 'Peter', '+14785550701');
insert into public.inbound_texts (provider_message_id, from_number, received_at)
values
  ('SMunin1', '+14785550799', '2026-12-04 12:00Z'),
  ('SMunin2', '+14785550799', '2026-12-04 12:05Z'),
  ('SMunin3', '+14785550898', '2026-12-04 12:06Z'),
  ('SMunin5', '+14785550701', '2026-12-04 12:07Z');
insert into public.unmatched_texts (id, provider_message_id, from_number, body, received_at)
values
  ('00000000-0000-0000-0000-000000000071', 'SMunin1', '+14785550799', 'hi this is Milton', '2026-12-04 12:00Z'),
  ('00000000-0000-0000-0000-000000000072', 'SMunin2', '+14785550799', 'my stapler', '2026-12-04 12:05Z'),
  ('00000000-0000-0000-0000-000000000073', 'SMunin3', '+14785550898', 'race me', '2026-12-04 12:06Z'),
  -- Held before Peter's number was saved to Initrode.
  ('00000000-0000-0000-0000-000000000074', 'SMunin5', '+14785550701', 'old text', '2026-12-04 12:07Z');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c007'::uuid;
  r record;
  v_group uuid;
  v_tickets int := (select count(*) from public.tickets);
  v_follow_ups int := (select count(*) from public.ticket_follow_ups);
begin
  -- Peter already has a pending text: the moved texts join its group.
  select * into r from public.desk_receive_client_text(
    'SMpeter1', '+14785550701', null, '2026-12-04 11:30Z', v_org, 'got it, thanks');
  assert r.out_status = 'pending', 'assign to inbox: fixture text is pending';
  v_group := r.out_pending_group_id;

  -- Globex can't take a number Initrode has; nothing is written.
  select * into r from public.desk_assign_unmatched_texts_to_conversation(
    '00000000-0000-0000-0000-000000000074', '00000000-0000-0000-0000-00000000c002', 'Peter',
    '2026-12-04 13:00Z');
  assert r.out_status = 'number_taken', 'assign to inbox: taken number refused';
  assert (select outcome from public.unmatched_texts where provider_message_id = 'SMunin5') = 'pending',
    'assign to inbox number_taken: text stays pending';
  assert not exists (select 1 from public.text_conversation_messages where provider_message_id = 'SMunin5'),
    'assign to inbox number_taken: nothing moved';

  select * into r from public.desk_assign_unmatched_texts_to_conversation(
    '00000000-0000-0000-0000-000000000072', v_org, 'Milton', '2026-12-04 13:00Z');
  assert r.out_status = 'assigned', 'assign to inbox: assigned';
  assert r.out_saved_contact, 'assign to inbox: number newly saved';
  assert r.out_moved = 2, 'assign to inbox: both held texts moved';
  assert r.out_pending_group_id = v_group, 'assign to inbox: joins the client''s pending group';
  assert (select organization_id from public.contact_phone_numbers where phone_e164 = '+14785550799') = v_org,
    'assign to inbox: number saved to the client';
  assert (select count(*) from public.text_conversation_messages m
          join public.text_conversations c on c.id = m.conversation_id
          where c.organization_id = v_org and m.from_number = '+14785550799'
            and m.pending_state = 'pending' and m.pending_group_id = v_group
            and m.ticket_id is null and m.direction = 'in') = 2,
    'assign to inbox: two Pending texts in the client''s conversation';
  assert (select created_at from public.text_conversation_messages where provider_message_id = 'SMunin1')
    = '2026-12-04 12:00Z'::timestamptz, 'assign to inbox: keeps when the text arrived';
  assert (select count(*) from public.inbound_texts i
          join public.text_conversation_messages m on m.id = i.conversation_message_id
          where i.provider_message_id in ('SMunin1', 'SMunin2')
            and m.provider_message_id = i.provider_message_id) = 2,
    'assign to inbox: inbound texts linked to their conversation messages';
  assert (select count(*) from public.unmatched_texts
          where from_number = '+14785550799' and outcome = 'assigned' and organization_id = v_org
            and ticket_id is null and resolved_at = '2026-12-04 13:00Z') = 2,
    'assign to inbox: both texts assigned, with no Ticket';
  assert (select last_message_at from public.text_conversations where organization_id = v_org)
    = '2026-12-04 12:05Z'::timestamptz, 'assign to inbox: conversation is as recent as the latest text';
  assert (select count(*) from public.tickets) = v_tickets, 'assign to inbox: no Ticket';
  assert (select count(*) from public.ticket_follow_ups) = v_follow_ups, 'assign to inbox: no follow-up';

  -- Again: already assigned, nothing new.
  select * into r from public.desk_assign_unmatched_texts_to_conversation(
    '00000000-0000-0000-0000-000000000071', v_org, 'Milton', '2026-12-04 13:01Z');
  assert r.out_status = 'assigned_already', 'assign to inbox retry: already assigned';
  assert (select count(*) from public.text_conversation_messages
          where from_number = '+14785550799') = 2, 'assign to inbox retry: nothing moved twice';

  -- The next text from the number is a client text, pending with the rest.
  select * into r from public.desk_receive_client_text(
    'SMunin4', '+14785550799', null, '2026-12-04 13:05Z', v_org, 'still about the stapler');
  assert r.out_status = 'pending' and r.out_pending_group_id = v_group,
    'assign to inbox: the next text joins the same pending group';

  select * into r from public.desk_assign_unmatched_texts_to_conversation(
    gen_random_uuid(), v_org, 'Nobody', '2026-12-04 13:00Z');
  assert r.out_status = 'not_found', 'assign to inbox: unknown text';
end $$;
reset role;

do $$
begin
  assert has_function_privilege('service_role',
    'public.desk_assign_unmatched_texts_to_conversation(uuid, uuid, text, timestamptz)', 'execute'),
    'service_role can assign to the inbox';
  assert not has_function_privilege('authenticated',
    'public.desk_assign_unmatched_texts_to_conversation(uuid, uuid, text, timestamptz)', 'execute'),
    'authenticated cannot assign to the inbox';
  assert not has_function_privilege('anon',
    'public.desk_assign_unmatched_texts_to_conversation(uuid, uuid, text, timestamptz)', 'execute'),
    'anon cannot assign to the inbox';
end $$;

-- 28b. The race: the assignment's transaction is still open (it holds the
--      number's lock). A text from that number arriving now waits for it,
--      then sees the saved number ('matched') instead of becoming Unmatched.
begin;
set local role service_role;
select out_status from public.desk_assign_unmatched_texts_to_conversation(
  '00000000-0000-0000-0000-000000000073', '00000000-0000-0000-0000-00000000c007', 'Bob',
  '2026-12-04 13:10Z') \g /dev/null
select dblink_connect('racer7', current_setting('desk_test.dsn')) \g /dev/null
select set_config('desk_test.racer7_pid',
  (select pid::text from dblink('racer7', 'select pg_backend_pid()') as x(pid int)), false) \g /dev/null
select dblink_send_query('racer7', $q$
  select out_status from public.desk_record_unmatched_text(
    'SMunrace7', '+14785550898', 'are you there', '2026-12-04 13:10:01Z')
$q$) \g /dev/null
select public.desk_test_wait_blocked_by_me(current_setting('desk_test.racer7_pid')::int,
  'assign race: the text waits for the number''s lock') \g /dev/null
commit;
do $$
declare
  v_status text;
begin
  select s into v_status from dblink_get_result('racer7') as x(s text);
  assert v_status = 'matched', 'assign race: the text is routed as a client text';
  assert not exists (select 1 from public.unmatched_texts where provider_message_id = 'SMunrace7'),
    'assign race: nothing recorded as Unmatched';
end $$;
select dblink_disconnect('racer7') \g /dev/null

-- 29. Convert to Ticket and Add to Ticket (#188): a pending group opens one
--     Text Ticket (the oldest text its opener, the rest messages, claims
--     linked, a 'convert' follow-up), or joins a Ticket of the same client
--     (Done reopens and its Notion reset is marked). Texts already in a
--     Ticket are never moved again; answered and archived ones still are.
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c009', 'Raviga', 'raviga'),
  ('00000000-0000-0000-0000-00000000c00a', 'Endframe', 'endframe');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c009', 'Laurie', '+14785550901');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description, done_at, last_activity_at)
values
  ('00000000-0000-0000-0000-00000000c9f1'::uuid, '00000000-0000-0000-0000-00000000c009', null,
    'portal', 'done', 'Old work', 'done', '2026-12-04 09:00Z', '2026-12-04 09:00Z'),
  ('00000000-0000-0000-0000-00000000caf2'::uuid, '00000000-0000-0000-0000-00000000c00a', null,
    'portal', 'done', 'Not theirs', 'x', '2026-12-04 09:00Z', '2026-12-04 09:00Z');
insert into public.ticket_notion_tasks (ticket_id, organization_id, notion_task_id, notion_status)
values ('00000000-0000-0000-0000-00000000c9f1', '00000000-0000-0000-0000-00000000c009', 'task-f1', 'Done');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c009'::uuid;
  v_done uuid := '00000000-0000-0000-0000-00000000c9f1'::uuid;
  r record;
  v_group uuid;
  v_ticket uuid;
begin
  -- Two pending texts, then convert.
  select * into r from public.desk_receive_client_text(
    'SMconv1', '+14785550901', null, '2026-12-04 12:00Z', v_org, 'hey');
  v_group := r.out_pending_group_id;
  perform public.desk_receive_client_text(
    'SMconv2', '+14785550901', null, '2026-12-04 12:01Z', v_org, 'the form is broken');
  select * into r from public.desk_convert_pending_texts(v_org, v_group, '  Form broken  ', '2026-12-04 12:05Z');
  assert r.out_status = 'converted', 'convert: converted, got ' || coalesce(r.out_status, 'null');
  v_ticket := r.out_ticket_id;
  assert r.out_ticket ->> 'title' = 'Form broken', 'convert: trimmed title';
  assert r.out_ticket -> 'organizations' ->> 'name' = 'Raviga', 'convert: returns the client name';
  assert (select created_by from public.tickets where id = v_ticket) is null, 'convert: no author';
  assert (select channel from public.tickets where id = v_ticket) = 'text', 'convert: a Text Ticket';
  assert (select description from public.tickets where id = v_ticket) = 'hey', 'convert: opener is the oldest text';
  assert (select count(*) from public.ticket_messages where ticket_id = v_ticket and body = 'the form is broken'
          and visibility = 'public' and channel = 'text' and created_at = '2026-12-04 12:01Z') = 1,
    'convert: the rest are public messages at their own time';
  assert (select count(*) from public.text_conversation_messages
          where pending_group_id = v_group and pending_state = 'converted' and ticket_id = v_ticket) = 2,
    'convert: both texts converted';
  assert (select opens_ticket from public.inbound_texts where provider_message_id = 'SMconv1'),
    'convert: the oldest claim opens the Ticket';
  assert (select ticket_id from public.inbound_texts where provider_message_id = 'SMconv2') = v_ticket,
    'convert: claims link to the Ticket';
  assert (select kind from public.ticket_follow_ups where ticket_id = v_ticket) = 'convert',
    'convert: a convert follow-up';

  -- A double-submit converts nothing more.
  select * into r from public.desk_convert_pending_texts(v_org, v_group, null, '2026-12-04 12:05:01Z');
  assert r.out_status = 'already_in_ticket' and r.out_ticket_id = v_ticket, 'convert again: already in the Ticket';
  assert (select count(*) from public.tickets where organization_id = v_org) = 2, 'convert again: one new Ticket';
  select * into r from public.desk_attach_pending_texts(v_org, v_group, v_done, '2026-12-04 12:06Z');
  assert r.out_status = 'already_in_ticket', 'attach after convert: refused';
  select * into r from public.desk_convert_pending_texts(
    v_org, '00000000-0000-0000-0000-0000000009a9'::uuid, null, '2026-12-04 12:06Z');
  assert r.out_status = 'not_found', 'convert: unknown group';

  -- An archived text joins a Done Ticket, which reopens.
  update public.tickets set status = 'done', done_at = '2026-12-04 12:07Z' where id = v_ticket;
  select * into r from public.desk_receive_client_text(
    'SMconv3', '+14785550901', null, '2026-12-04 12:10Z', v_org, 'thanks!');
  v_group := r.out_pending_group_id;
  assert r.out_status = 'pending', 'attach: the text is pending (no Open Ticket)';
  assert public.desk_archive_pending_group(v_org, v_group) = 'archived', 'attach: archived first';
  select * into r from public.desk_attach_pending_texts(
    v_org, v_group, '00000000-0000-0000-0000-00000000caf2'::uuid, '2026-12-04 12:11Z');
  assert r.out_status = 'ticket_not_found', 'attach: another client''s Ticket is refused';
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMconv3')
    = 'archived', 'attach refused: nothing moved';
  select * into r from public.desk_attach_pending_texts(v_org, v_group, v_done, '2026-12-04 12:12Z');
  assert r.out_status = 'attached' and r.out_previous_status = 'done', 'attach: attached to the Done Ticket';
  assert (select status from public.tickets where id = v_done) = 'open', 'attach: Done reopens';
  assert (select done_at from public.tickets where id = v_done) is null, 'attach: done_at cleared';
  assert (select last_activity_at from public.tickets where id = v_done) = '2026-12-04 12:12Z', 'attach: activity';
  assert (select reset_pending from public.ticket_notion_tasks where ticket_id = v_done) is not null,
    'attach: Notion reset marked';
  assert (select count(*) from public.ticket_messages where ticket_id = v_done and body = 'thanks!') = 1,
    'attach: one message';
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMconv3')
    = 'attached', 'attach: marked attached';
  assert (select message_id from public.inbound_texts where provider_message_id = 'SMconv3') is not null,
    'attach: claim linked';
  select * into r from public.desk_attach_pending_texts(v_org, v_group, v_done, '2026-12-04 12:13Z');
  assert r.out_status = 'already_in_ticket' and r.out_ticket_id = v_done, 'attach again: already in the Ticket';
  assert (select count(*) from public.ticket_messages where ticket_id = v_done and body = 'thanks!') = 1,
    'attach again: still one message';
end $$;
reset role;

do $$
begin
  assert not has_function_privilege('authenticated',
    'public.desk_convert_pending_texts(uuid, uuid, text, timestamptz)', 'execute'),
    'authenticated cannot convert pending texts';
  assert not has_function_privilege('authenticated',
    'public.desk_attach_pending_texts(uuid, uuid, uuid, timestamptz)', 'execute'),
    'authenticated cannot attach pending texts';
  assert has_function_privilege('service_role',
    'public.desk_convert_pending_texts(uuid, uuid, text, timestamptz)', 'execute'),
    'service_role can convert pending texts';
end $$;

-- 30. Delivery status (#189): callbacks apply forward only by MessageSid,
--     unknown SIDs are ignored; a Ticket reply's text and its email
--     fallback are saved in the conversation; Try again claims one retry
--     per failed text.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c006'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_ticket uuid := '00000000-0000-0000-0000-0000000000e9'::uuid;
  v_reply uuid;
  v_message uuid;
  v_message2 uuid;
  v_outbound uuid;
  r record;
begin
  select id into v_reply from public.text_conversation_messages where provider_message_id = 'SMreply1';

  -- A SID no outbound text has (yet) is staged, not applied to anything.
  assert public.desk_record_text_delivery('SMnobody', 'delivered', null, '2026-12-04 12:00Z') = 'staged',
    'delivery: unknown SID staged';
  assert public.desk_record_text_delivery('SMinboxdismiss1', 'delivered', null, '2026-12-04 12:00Z') = 'staged',
    'delivery: an inbound SID is not an outbound text';
  assert (select delivery_status from public.text_conversation_messages
          where provider_message_id = 'SMinboxdismiss1') is null, 'delivery: the inbound text is untouched';
  assert public.desk_record_text_delivery('SMreply1', 'sent', null, '2026-12-04 12:00Z') = 'applied',
    'delivery: sent applied';
  assert public.desk_record_text_delivery('SMreply1', 'queued', null, '2026-12-04 12:01Z') = 'stale',
    'delivery: queued after sent is stale';
  assert public.desk_record_text_delivery('SMreply1', 'undelivered', '30003', '2026-12-04 12:02Z') = 'applied',
    'delivery: undelivered applied';
  assert public.desk_record_text_delivery('SMreply1', 'failed', '30008', '2026-12-04 12:03Z') = 'stale',
    'delivery: failed after undelivered is stale';
  assert public.desk_record_text_delivery('SMreply1', 'sent', null, '2026-12-04 12:03Z') = 'stale',
    'delivery: sent after undelivered is stale';
  select * into r from public.text_conversation_messages where id = v_reply;
  assert r.delivery_status = 'undelivered' and r.delivery_error_code = '30003'
    and r.delivery_status_at = '2026-12-04 12:02Z', 'delivery: undelivered kept with its code';

  -- Try again: one retry per failed text.
  select * into r from public.desk_start_text_retry(v_org, v_reply, v_kyle, '2026-12-04 12:05Z');
  assert r.out_status = 'claimed', 'retry: claimed, got ' || coalesce(r.out_status, 'null');
  assert r.out_to_number = '+14785550602' and r.out_body = 'Looking now', 'retry: same number and body';
  assert (select retry_of_id from public.text_conversation_messages where id = r.out_conversation_message_id)
    = v_reply, 'retry: points at the failed text';
  perform public.desk_finish_conversation_reply(r.out_conversation_message_id, 'sent', 'SMretry1', '2026-12-04 12:05Z');
  assert (select delivery_status from public.text_conversation_messages where provider_message_id = 'SMretry1')
    = 'queued', 'retry: queued';
  select * into r from public.desk_start_text_retry(v_org, v_reply, v_kyle, '2026-12-04 12:06Z');
  assert r.out_status = 'duplicate', 'retry again: duplicate';
  select * into r from public.desk_start_text_retry(
    '00000000-0000-0000-0000-00000000c005'::uuid, v_reply, v_kyle, '2026-12-04 12:06Z');
  assert r.out_status = 'not_found', 'retry: another client''s text is not found';
  select * into r from public.desk_start_text_retry(
    v_org, (select id from public.text_conversation_messages where provider_message_id = 'SMretry1'),
    v_kyle, '2026-12-04 12:06Z');
  assert r.out_status = 'not_failed', 'retry: a queued text has not failed';

  -- A delivered callback still wins over the failure.
  assert public.desk_record_text_delivery('SMreply1', 'delivered', null, '2026-12-04 12:07Z') = 'applied',
    'delivery: delivered beats undelivered';
  assert (select delivery_error_code from public.text_conversation_messages where id = v_reply) is null,
    'delivery: error code cleared';

  -- A Ticket reply's text, saved with its Ticket message.
  insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
  values (v_ticket, v_org, null, 'text', 'open', 'Server', 'server');
  insert into public.ticket_messages (ticket_id, organization_id, author_id, visibility, body)
  values (v_ticket, v_org, v_kyle, 'public', 'Fixed.') returning id into v_message;
  insert into public.outbound_client_texts (ticket_id, organization_id, to_number, kind, authorized_at, outcome)
  values (v_ticket, v_org, '+14785550602', 'reply', '2026-12-04 12:10Z', 'sending') returning id into v_outbound;
  perform public.desk_record_ticket_reply_text(
    v_outbound, 'SMticketreply1', v_ticket, v_message, v_org, 'Fixed.', v_kyle, '2026-12-04 12:10Z');
  perform public.desk_record_ticket_reply_text(
    v_outbound, 'SMticketreply1', v_ticket, v_message, v_org, 'Fixed.', v_kyle, '2026-12-04 12:10Z');
  assert (select outcome from public.outbound_client_texts where id = v_outbound) = 'sent', 'ticket text: sent';
  select * into r from public.text_conversation_messages where ticket_message_id = v_message;
  assert r.direction = 'out' and r.provider_message_id = 'SMticketreply1' and r.delivery_status = 'queued'
    and r.ticket_id = v_ticket and r.to_number = '+14785550602' and r.pending_state is null,
    'ticket text: an outbound conversation text';
  assert (select count(*) from public.text_conversation_messages where ticket_message_id = v_message) = 1,
    'ticket text: saved once';

  -- And one that went by email instead.
  insert into public.ticket_messages (ticket_id, organization_id, author_id, visibility, body)
  values (v_ticket, v_org, v_kyle, 'public', 'By email.') returning id into v_message2;
  perform public.desk_record_ticket_reply_email_fallback(v_ticket, v_message2, v_org, 'By email.', v_kyle,
    '2026-12-04 12:11Z');
  perform public.desk_record_ticket_reply_email_fallback(v_ticket, v_message2, v_org, 'By email.', v_kyle,
    '2026-12-04 12:11Z');
  select * into r from public.text_conversation_messages where ticket_message_id = v_message2;
  assert r.delivery_status = 'email_fallback' and r.provider_message_id is null, 'fallback: saved';
  assert (select count(*) from public.text_conversation_messages where ticket_message_id = v_message2) = 1,
    'fallback: saved once';

  -- A retried Ticket reply leaves the client's Pending texts alone.
  update public.tickets set status = 'done', done_at = '2026-12-04 12:12Z' where id = v_ticket;
  select * into r from public.desk_receive_client_text(
    'SMpendingretry1', '+14785550602', null, '2026-12-04 12:13Z', v_org, 'one more thing');
  assert r.out_status = 'pending', 'pending: got ' || r.out_status;
  perform public.desk_record_text_delivery('SMticketreply1', 'failed', '30008', '2026-12-04 12:14Z');
  select * into r from public.desk_start_text_retry(
    v_org, (select id from public.text_conversation_messages where provider_message_id = 'SMticketreply1'),
    v_kyle, '2026-12-04 12:15Z');
  assert r.out_status = 'claimed', 'ticket retry: claimed';
  assert (select ticket_id from public.text_conversation_messages where id = r.out_conversation_message_id)
    = v_ticket, 'ticket retry: on the same Ticket';
  perform public.desk_finish_conversation_reply(r.out_conversation_message_id, 'sent', 'SMretry2', '2026-12-04 12:15Z');
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMpendingretry1')
    = 'pending', 'ticket retry: pending text left pending';
end $$;
reset role;

do $$
begin
  assert not has_function_privilege('authenticated',
    'public.desk_record_text_delivery(text, text, text, timestamptz)', 'execute'),
    'authenticated cannot record deliveries';
  assert not has_function_privilege('authenticated',
    'public.desk_start_text_retry(uuid, uuid, uuid, timestamptz)', 'execute'),
    'authenticated cannot retry texts';
  assert not has_function_privilege('authenticated',
    'public.desk_record_ticket_reply_text(uuid, text, uuid, uuid, uuid, text, uuid, timestamptz)', 'execute'),
    'authenticated cannot record ticket texts';
  assert not has_function_privilege('authenticated',
    'public.desk_record_ticket_reply_email_fallback(uuid, uuid, uuid, text, uuid, timestamptz)', 'execute'),
    'authenticated cannot record fallbacks';
  assert has_function_privilege('service_role',
    'public.desk_record_text_delivery(text, text, text, timestamptz)', 'execute'),
    'service_role records deliveries';
end $$;

-- 31. Inbox review fixes (20261204190000).
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c0a1', 'Aviato', 'aviato');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c0a1', 'Erlich', '+14785551001');
insert into public.inbound_texts (provider_message_id, from_number, received_at)
values ('SMrvun1', '+14785551099', '2026-12-05 09:00Z');
insert into public.unmatched_texts (id, provider_message_id, from_number, body, received_at)
values ('00000000-0000-0000-0000-0000000000a9', 'SMrvun1', '+14785551099', 'this is Nelson', '2026-12-05 09:00Z');

set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c0a1'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_ticket uuid := '00000000-0000-0000-0000-0000000000ea'::uuid;
  r record;
  v_reply uuid;
  v_retry uuid;
begin
  -- A late-committing older text never moves a Ticket's activity backward.
  insert into public.tickets (id, organization_id, created_by, channel, status, title, description, last_activity_at)
  values (v_ticket, v_org, null, 'text', 'open', 'Site', 'site', '2026-12-05 08:00:03Z');
  select * into r from public.desk_receive_client_text(
    'SMrvlate1', '+14785551001', null, '2026-12-05 08:00:01Z', v_org, 'sent a moment ago');
  assert r.out_status = 'joined', 'late text: joined, got ' || r.out_status;
  assert (select last_activity_at from public.tickets where id = v_ticket) = '2026-12-05 08:00:03Z',
    'late text: Ticket activity not moved backward';
  assert (select created_at from public.text_conversation_messages where provider_message_id = 'SMrvlate1')
    = '2026-12-05 08:00:01Z', 'late text: keeps its received time';
  update public.tickets set status = 'done', done_at = '2026-12-05 08:30Z' where id = v_ticket;

  -- A withdrawn claim doesn't advance the Inbox's order.
  select * into r from public.desk_receive_client_text(
    'SMrvpend1', '+14785551001', null, '2026-12-05 10:00Z', v_org, 'is the site down?');
  assert r.out_status = 'pending', 'pending: got ' || r.out_status;
  select * into r from public.desk_start_conversation_reply(
    v_org, '00000000-0000-0000-0000-0000000001b1'::uuid, 'not this one', v_kyle, '2026-12-05 10:06Z');
  perform public.desk_finish_conversation_reply(r.out_conversation_message_id, 'not_sent', null, '2026-12-05 10:06Z');
  assert (select last_message_at from public.text_conversations where organization_id = v_org)
    = '2026-12-05 10:00Z', 'withdrawn claim: last message time unchanged';

  -- A text assigned while the reply was in flight isn't answered by it.
  select * into r from public.desk_start_conversation_reply(
    v_org, '00000000-0000-0000-0000-0000000001b2'::uuid, 'Looking now', v_kyle, '2026-12-05 10:10Z');
  assert r.out_status = 'claimed', 'reply: claimed';
  v_reply := r.out_conversation_message_id;
  perform public.desk_assign_unmatched_texts_to_conversation(
    '00000000-0000-0000-0000-0000000000a9', v_org, 'Nelson', '2026-12-05 10:11Z');
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMrvun1')
    = 'pending', 'assigned: pending before the reply finishes';
  perform public.desk_finish_conversation_reply(v_reply, 'sent', 'SMrvreply1', '2026-12-05 10:12Z');
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMrvpend1')
    = 'answered', 'reply: the text in view is answered';
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMrvun1')
    = 'pending', 'reply: the text assigned meanwhile stays pending';
  assert (select last_message_at from public.text_conversations where organization_id = v_org)
    = '2026-12-05 10:10Z', 'kept reply: last message time advanced';

  -- A repeat Try again returns the first retry, even after a late delivered.
  perform public.desk_record_text_delivery('SMrvreply1', 'undelivered', '30003', '2026-12-05 10:13Z');
  select * into r from public.desk_start_text_retry(v_org, v_reply, v_kyle, '2026-12-05 10:14Z');
  assert r.out_status = 'claimed', 'retry: claimed';
  v_retry := r.out_conversation_message_id;
  perform public.desk_finish_conversation_reply(v_retry, 'sent', 'SMrvretry1', '2026-12-05 10:14Z');
  perform public.desk_record_text_delivery('SMrvreply1', 'delivered', null, '2026-12-05 10:15Z');
  select * into r from public.desk_start_text_retry(v_org, v_reply, v_kyle, '2026-12-05 10:16Z');
  assert r.out_status = 'duplicate' and r.out_conversation_message_id = v_retry,
    'retry after delivered: the first retry, got ' || r.out_status;
  -- The retry answered what was pending at its claim, Nelson's text included.
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMrvun1')
    = 'answered', 'retry: answers the texts pending at its claim';

  select * into r from public.desk_receive_client_text(
    'SMrvpend2', '+14785551001', null, '2026-12-05 10:19Z', v_org, 'also the logo');
  assert r.out_status = 'pending', 'pending 2: got ' || r.out_status;
end $$;
reset role;

-- 31b. No reply needed serializes with an incoming text: while the archive's
--      transaction is open, the text waits for the client's intake lock,
--      then starts a new group instead of joining the archived one.
begin;
set local role service_role;
select public.desk_archive_pending_group('00000000-0000-0000-0000-00000000c0a1',
  (select pending_group_id from public.text_conversation_messages where provider_message_id = 'SMrvpend2')) \g /dev/null
select dblink_connect('racer10', current_setting('desk_test.dsn')) \g /dev/null
select set_config('desk_test.racer10_pid',
  (select pid::text from dblink('racer10', 'select pg_backend_pid()') as x(pid int)), false) \g /dev/null
select dblink_send_query('racer10', $q$
  select out_status, out_pending_group_id from public.desk_receive_client_text(
    'SMrvrace1', '+14785551001', null, '2026-12-05 10:20Z',
    '00000000-0000-0000-0000-00000000c0a1'::uuid, 'one more thing')
$q$) \g /dev/null
select public.desk_test_wait_blocked_by_me(current_setting('desk_test.racer10_pid')::int,
  'dismiss race: the text waits for the client''s intake lock') \g /dev/null
commit;
do $$
declare
  v_status text;
  v_group uuid;
begin
  select s, g into v_status, v_group from dblink_get_result('racer10') as x(s text, g uuid);
  assert v_status = 'pending', 'dismiss race: the text is pending';
  assert v_group <> (select pending_group_id from public.text_conversation_messages
                     where provider_message_id = 'SMrvpend2'), 'dismiss race: a new group';
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMrvpend2')
    = 'archived', 'dismiss race: the old group archived';
end $$;
select dblink_disconnect('racer10') \g /dev/null


-- 32. Council round 1 fixes (20261204200000).
reset role;
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c0b1', 'Council One', 'council-one'),
  ('00000000-0000-0000-0000-00000000c0b2', 'Council Two', 'council-two');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c0b1', 'Gavin', '+14785552001'),
  ('00000000-0000-0000-0000-00000000c0b1', 'Big Head', '+14785552002'),
  ('00000000-0000-0000-0000-00000000c0b2', 'Richard', '+14785552101');

set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c0b1'::uuid;
  v_other uuid := '00000000-0000-0000-0000-00000000c0b2'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_business text := '+14787775799';
  v_request uuid := '00000000-0000-4000-8000-0000000c0b01'::uuid;
  v_ticket uuid := '00000000-0000-0000-0000-0000000000eb'::uuid;
  v_reply uuid;
  v_reply2 uuid;
  v_retry uuid;
  v_claim uuid;
  v_outbound uuid;
  r record;
begin
  -- An assigned Unmatched text has no to_number: the reply is still from
  -- the Business number.
  select * into r from public.desk_receive_client_text(
    'SMcrin1', '+14785552001', null, '2026-12-06 10:00Z', v_org, 'is the site down?');
  assert r.out_status = 'pending', 'council: pending text';

  -- The reply box showed another number: nothing is claimed.
  select * into r from public.desk_start_conversation_reply(
    v_org, v_request, 'Looking now', v_kyle, '2026-12-06 10:01Z', '+14785552002', v_business);
  assert r.out_status = 'number_changed' and r.out_to_number = '+14785552001',
    'council: number changed, got ' || r.out_status;
  assert not exists (select 1 from public.text_conversation_messages where request_id = v_request),
    'council: number changed claims nothing';

  select * into r from public.desk_start_conversation_reply(
    v_org, v_request, 'Looking now', v_kyle, '2026-12-06 10:01Z', '+14785552001', v_business);
  assert r.out_status = 'claimed', 'council: claimed, got ' || r.out_status;
  v_reply := r.out_conversation_message_id;
  assert (select from_number from public.text_conversation_messages where id = v_reply) = v_business,
    'council: from the Business number';

  -- Repeats: in flight; another body or another client is a conflict.
  select * into r from public.desk_start_conversation_reply(
    v_org, v_request, 'Looking now', v_kyle, '2026-12-06 10:01:30Z', '+14785552001', v_business);
  assert r.out_status = 'duplicate' and r.out_send_state = 'in_flight', 'council: repeat in flight';
  select * into r from public.desk_start_conversation_reply(
    v_org, v_request, 'Something else', v_kyle, '2026-12-06 10:01:30Z', null, v_business);
  assert r.out_status = 'conflict', 'council: another body is a conflict';
  select * into r from public.desk_start_conversation_reply(
    v_other, v_request, 'Looking now', v_kyle, '2026-12-06 10:01:30Z', null, v_business);
  assert r.out_status = 'conflict', 'council: another client is a conflict';

  -- The re-check reserves the number: Client setup can't remove it or turn
  -- its texting off; a rename goes through.
  select * into r from public.desk_confirm_conversation_text(v_reply, v_org);
  assert r.out_status = 'confirmed' and r.out_to_number = '+14785552001', 'council: confirmed';
  assert (select sending_at from public.text_conversation_messages where id = v_reply) is not null,
    'council: reserved';
  select * into r from public.desk_confirm_conversation_text(v_reply, v_other);
  assert r.out_status = 'not_found', 'council: another client''s claim is not found';
  begin
    perform public.replace_contact_phones(v_org, jsonb_build_array(
      jsonb_build_object('contact_name', 'Big Head', 'phone_e164', '+14785552002')));
    assert false, 'council: removing a reserved number must fail';
  exception when sqlstate '55006' then null;
  end;
  begin
    perform public.replace_contact_phones(v_org, jsonb_build_array(
      jsonb_build_object('contact_name', 'Gavin', 'phone_e164', '+14785552001', 'texting_enabled', false),
      jsonb_build_object('contact_name', 'Big Head', 'phone_e164', '+14785552002')));
    assert false, 'council: texting off on a reserved number must fail';
  exception when sqlstate '55006' then null;
  end;
  perform public.replace_contact_phones(v_org, jsonb_build_array(
    jsonb_build_object('contact_name', 'Gavin B', 'phone_e164', '+14785552001'),
    jsonb_build_object('contact_name', 'Big Head', 'phone_e164', '+14785552002')));

  -- Twilio's callback lands before the SID is saved: staged, then applied.
  assert public.desk_record_text_delivery('SMcr1', 'sent', null, '2026-12-06 10:01:02Z') = 'staged',
    'council: early sent staged';
  assert public.desk_record_text_delivery('SMcr1', 'delivered', null, '2026-12-06 10:01:03Z') = 'staged',
    'council: early delivered staged';
  assert public.desk_record_text_delivery('SMcr1', 'sent', null, '2026-12-06 10:01:04Z') = 'staged',
    'council: a late sent is staged too';
  assert (select status from public.text_delivery_early_statuses where provider_message_id = 'SMcr1') = 'delivered',
    'council: staged forward only';
  perform public.desk_finish_conversation_reply(v_reply, 'sent', 'SMcr1', '2026-12-06 10:01:05Z');
  select * into r from public.text_conversation_messages where id = v_reply;
  assert r.delivery_status = 'delivered' and r.delivery_status_at = '2026-12-06 10:01:03Z',
    'council: early status applied, got ' || coalesce(r.delivery_status, 'null');
  assert r.sending_at is null and r.send_finished_at = '2026-12-06 10:01:05Z', 'council: reservation cleared';
  assert not exists (select 1 from public.text_delivery_early_statuses where provider_message_id = 'SMcr1'),
    'council: staged row used';
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMcrin1')
    = 'answered', 'council: the reply answered the text';
  select * into r from public.desk_start_conversation_reply(
    v_org, v_request, 'Looking now', v_kyle, '2026-12-06 10:30Z', null, v_business);
  assert r.out_status = 'duplicate' and r.out_send_state = 'sent' and r.out_provider_message_id = 'SMcr1',
    'council: repeat after it went out';

  -- The number moves to another client, or its texting is turned off,
  -- between the claim and the re-check: not confirmed, nothing reserved.
  select * into r from public.desk_start_conversation_reply(
    v_org, gen_random_uuid(), 'One more thing', v_kyle, '2026-12-06 10:05Z', null, v_business);
  v_claim := r.out_conversation_message_id;
  update public.contact_phone_numbers set organization_id = v_other where phone_e164 = '+14785552001';
  select * into r from public.desk_confirm_conversation_text(v_claim, v_org);
  assert r.out_status = 'no_number' and r.out_to_number is null, 'council: moved number not confirmed';
  update public.contact_phone_numbers set organization_id = v_org where phone_e164 = '+14785552001';
  update public.contact_phone_numbers set texting_enabled = false where phone_e164 = '+14785552001';
  select * into r from public.desk_confirm_conversation_text(v_claim, v_org);
  assert r.out_status = 'texting_off', 'council: texting off not confirmed';
  update public.contact_phone_numbers set texting_enabled = true where phone_e164 = '+14785552001';
  assert (select sending_at from public.text_conversation_messages where id = v_claim) is null,
    'council: a refused re-check reserves nothing';
  perform public.desk_finish_conversation_reply(v_claim, 'not_sent', null, '2026-12-06 10:05Z');
  assert not exists (select 1 from public.text_conversation_messages where id = v_claim),
    'council: a refused claim is removed';

  -- A claim whose request died is unknown on a repeat, never sent.
  select * into r from public.desk_start_conversation_reply(
    v_org, '00000000-0000-4000-8000-0000000c0b02'::uuid, 'Lost', v_kyle, '2026-12-06 10:06Z', null, v_business);
  select * into r from public.desk_start_conversation_reply(
    v_org, '00000000-0000-4000-8000-0000000c0b02'::uuid, 'Lost', v_kyle, '2026-12-06 10:08Z', null, v_business);
  assert r.out_status = 'duplicate' and r.out_send_state = 'unknown', 'council: abandoned claim is unknown';
  select * into r from public.desk_confirm_conversation_text(r.out_conversation_message_id, v_org);
  assert r.out_status = 'confirmed', 'council: an unfinished claim can still be confirmed';

  -- Canceled counts as failed; Try again answers what the original answered.
  select * into r from public.desk_start_conversation_reply(
    v_org, gen_random_uuid(), 'Fixed it', v_kyle, '2026-12-06 10:10Z', null, v_business);
  v_reply2 := r.out_conversation_message_id;
  perform public.desk_finish_conversation_reply(v_reply2, 'sent', 'SMcr2', '2026-12-06 10:10Z');
  assert public.desk_record_text_delivery('SMcr2', 'canceled', null, '2026-12-06 10:11Z') = 'applied',
    'council: canceled applied';
  assert (select delivery_status from public.text_conversation_messages where id = v_reply2) = 'failed',
    'council: canceled is failed';
  assert public.desk_text_delivery_rank('canceled') = 2, 'council: canceled ranks as failed';
  select * into r from public.desk_receive_client_text(
    'SMcrin2', '+14785552001', null, '2026-12-06 10:12Z', v_org, 'also the logo');
  select * into r from public.desk_start_text_retry(v_org, v_reply2, v_kyle, '2026-12-06 10:13Z', v_business);
  assert r.out_status = 'claimed', 'council: retry claimed, got ' || r.out_status;
  v_retry := r.out_conversation_message_id;
  assert (select answers_pending_ids from public.text_conversation_messages where id = v_retry)
    = (select answers_pending_ids from public.text_conversation_messages where id = v_reply2),
    'council: retry carries the original''s answers';
  assert (select from_number from public.text_conversation_messages where id = v_retry) = v_business,
    'council: retry from the Business number';
  select * into r from public.desk_start_text_retry(v_org, v_reply2, v_kyle, '2026-12-06 10:13:20Z', v_business);
  assert r.out_status = 'duplicate' and r.out_conversation_message_id = v_retry and r.out_send_state = 'in_flight',
    'council: retry repeat in flight';
  select * into r from public.desk_confirm_conversation_text(v_retry, v_org);
  assert r.out_status = 'confirmed', 'council: retry confirmed';
  perform public.desk_finish_conversation_reply(v_retry, 'sent', 'SMcr3', '2026-12-06 10:13:30Z');
  assert (select pending_state from public.text_conversation_messages where provider_message_id = 'SMcrin2')
    = 'pending', 'council: a text after the original reply stays pending';
  select * into r from public.desk_start_text_retry(v_org, v_reply2, v_kyle, '2026-12-06 10:20Z', v_business);
  assert r.out_status = 'duplicate' and r.out_send_state = 'sent', 'council: retry repeat sent';

  -- A texted Ticket reply: from the Business number, early status applied.
  insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
  values (v_ticket, v_org, null, 'text', 'open', 'Logo', 'logo');
  insert into public.outbound_client_texts (ticket_id, organization_id, to_number, kind, authorized_at, outcome)
  values (v_ticket, v_org, '+14785552001', 'reply', '2026-12-06 10:40Z', 'sending')
  returning id into v_outbound;
  assert public.desk_record_text_delivery('SMcrt1', 'undelivered', '30003', '2026-12-06 10:40:01Z') = 'staged',
    'council: early Ticket reply status staged';
  perform public.desk_record_ticket_reply_text(
    v_outbound, 'SMcrt1', v_ticket, null, v_org, 'On it.', v_kyle, '2026-12-06 10:40Z', v_business);
  select * into r from public.text_conversation_messages where provider_message_id = 'SMcrt1';
  assert r.from_number = v_business and r.delivery_status = 'undelivered' and r.delivery_error_code = '30003',
    'council: Ticket reply text from the Business number with its early status';

  -- Convert opens the Ticket at the first text's time.
  perform public.desk_receive_client_text(
    'SMcrpp1', '+14785552101', '+14787775799', '2026-12-06 09:00Z', v_other, 'the form is broken');
  perform public.desk_receive_client_text(
    'SMcrpp2', '+14785552101', '+14787775799', '2026-12-06 09:30Z', v_other, 'still broken');
  select * into r from public.desk_convert_pending_texts(v_other,
    (select pending_group_id from public.text_conversation_messages where provider_message_id = 'SMcrpp1'),
    'Form', '2026-12-06 12:00Z');
  assert r.out_status = 'converted', 'council: converted';
  assert (select created_at from public.tickets where id = r.out_ticket_id) = '2026-12-06 09:00Z',
    'council: Ticket opens at the first text';
  assert (select last_activity_at from public.tickets where id = r.out_ticket_id) = '2026-12-06 12:00Z',
    'council: last activity is the convert';
end $$;
reset role;

-- 32b. Grants: the new functions and table are service-role only.
do $$
begin
  assert not has_function_privilege('authenticated',
    'public.desk_confirm_conversation_text(uuid, uuid)', 'execute'), 'grant: confirm not for authenticated';
  assert has_function_privilege('service_role',
    'public.desk_confirm_conversation_text(uuid, uuid)', 'execute'), 'grant: confirm for service_role';
  assert not has_function_privilege('authenticated',
    'public.desk_start_conversation_reply(uuid, uuid, text, uuid, timestamptz, text, text)', 'execute'),
    'grant: reply claim not for authenticated';
  assert not has_table_privilege('authenticated', 'public.text_delivery_early_statuses', 'select'),
    'grant: staged statuses not readable by authenticated';
  assert has_table_privilege('service_role', 'public.text_delivery_early_statuses', 'insert'),
    'grant: staged statuses writable by service_role';
end $$;

-- 33. Council round 2 fixes (20261204210000).
reset role;
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c0c1', 'Council Three', 'council-three'),
  ('00000000-0000-0000-0000-00000000c0c2', 'Council Four', 'council-four');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c0c1', 'Monica', '+14785553001'),
  ('00000000-0000-0000-0000-00000000c0c2', 'Jared', '+14785553101');

-- 33a. Try again: the original's late 'delivered' lands between the retry's
--      claim and its re-check. The re-check withdraws the retry; nothing
--      is sent twice, and a repeat finds nothing to retry.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c0c1'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_business text := '+14787775799';
  v_reply uuid;
  v_retry uuid;
  r record;
begin
  perform public.desk_receive_client_text(
    'SMr2in1', '+14785553001', v_business, now() - interval '5 minutes', v_org, 'is it fixed?');
  select * into r from public.desk_start_conversation_reply(
    v_org, '00000000-0000-4000-8000-0000000c0c01'::uuid, 'Yes', v_kyle, now() - interval '4 minutes',
    '+14785553001', v_business);
  v_reply := r.out_conversation_message_id;
  select * into r from public.desk_confirm_conversation_text(v_reply, v_org);
  assert r.out_status = 'confirmed', 'round 2: reply confirmed';
  perform public.desk_finish_conversation_reply(v_reply, 'sent', 'SMr2out1', now() - interval '4 minutes');
  assert public.desk_record_text_delivery('SMr2out1', 'undelivered', '30003', now() - interval '3 minutes')
    = 'applied', 'round 2: undelivered';

  select * into r from public.desk_start_text_retry(v_org, v_reply, v_kyle, now(), v_business);
  assert r.out_status = 'claimed', 'round 2: retry claimed';
  v_retry := r.out_conversation_message_id;
  assert public.desk_record_text_delivery('SMr2out1', 'delivered', null, now()) = 'applied',
    'round 2: the original''s late delivered';

  select * into r from public.desk_confirm_conversation_text(v_retry, v_org);
  assert r.out_status = 'not_retryable' and r.out_to_number is null,
    'round 2: retry withdrawn at the re-check, got ' || r.out_status;
  assert not exists (select 1 from public.text_conversation_messages where id = v_retry),
    'round 2: the retry claim is gone';
  select * into r from public.desk_start_text_retry(v_org, v_reply, v_kyle, now(), v_business);
  assert r.out_status = 'not_failed', 'round 2: nothing to retry now';
end $$;
reset role;

-- 33b. A save that read the client's numbers before another save added one.
--      The first save (racer6, removing every number) waits on the
--      client's lock held here; this session adds a number and commits.
--      The first save then holds no lock for that number, so it refuses
--      (40001) instead of removing it unchecked.
begin;
select pg_advisory_xact_lock(
  hashtextextended('contact_phone_numbers:00000000-0000-0000-0000-00000000c0c2', 0)) \g /dev/null
select dblink_connect('racer6', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer6', $q$
  select count(*) from public.replace_contact_phones(
    '00000000-0000-0000-0000-00000000c0c2'::uuid, '[]'::jsonb)
$q$) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer6') = 1, 'save race: the first save waits for the client''s lock';
end $$;
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c0c2', 'Dinesh', '+14785553102');
commit;
do $$
begin
  perform * from dblink_get_result('racer6', false) as t(n bigint);
  assert dblink_error_message('racer6') like '%numbers changed during the save%',
    'save race: refused, got ' || coalesce(dblink_error_message('racer6'), 'no error');
  assert (select count(*) from public.contact_phone_numbers
    where organization_id = '00000000-0000-0000-0000-00000000c0c2') = 2,
    'save race: nothing removed';
end $$;
select dblink_disconnect('racer6') \g /dev/null

-- A save that starts afresh locks every number and goes through.
set role service_role;
select count(*) from public.replace_contact_phones('00000000-0000-0000-0000-00000000c0c2'::uuid,
  jsonb_build_array(jsonb_build_object('contact_name', 'Jared', 'phone_e164', '+14785553101'))) \g /dev/null
reset role;
do $$
begin
  assert (select array_agg(phone_e164) from public.contact_phone_numbers
    where organization_id = '00000000-0000-0000-0000-00000000c0c2') = array['+14785553101'],
    'save race: a fresh save applies';
end $$;

-- 34. Every new Portal Ticket and Logged ticket gets a follow-up in the
--     same transaction (20270102193020_new_ticket_follow_ups.sql).
insert into auth.users (id, email)
values ('00000000-0000-0000-0000-0000000f3b01', 'member@follow-ups.example.test');
insert into public.profiles (id, email, role)
values ('00000000-0000-0000-0000-0000000f3b01', 'member@follow-ups.example.test', 'client');
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000f3c01', 'Initech', 'initech-follow-ups'),
       ('00000000-0000-0000-0000-0000000f3c02', 'Hooli', 'hooli-follow-ups');
insert into public.organization_members (organization_id, user_id)
values ('00000000-0000-0000-0000-0000000f3c01', '00000000-0000-0000-0000-0000000f3b01');

-- 34a. The desk's own inserts (service role) record an unclaimed follow-up.
set role service_role;
do $$
declare
  v_channel public.ticket_channel;
  v_ticket uuid;
  v_row public.ticket_follow_ups%rowtype;
  v_claim jsonb;
begin
  foreach v_channel in array array['portal', 'logged', 'email']::public.ticket_channel[] loop
    insert into public.tickets (organization_id, created_by, channel, title, description)
    values ('00000000-0000-0000-0000-0000000f3c01', null, v_channel, 'Desk ' || v_channel, 'x')
    returning id into v_ticket;

    select * into v_row from public.ticket_follow_ups where ticket_id = v_ticket;
    assert found, v_channel || ': a follow-up is recorded with the Ticket';
    assert v_row.kind = 'new_ticket', v_channel || ': kind new_ticket';
    assert v_row.claimed_at is null and v_row.done_at is null and v_row.welcome_phone is null
      and v_row.kyle_alert_attempted_at is null and v_row.kyle_alerted_at is null,
      v_channel || ': the follow-up starts untouched';

    v_claim := public.desk_claim_ticket_follow_up(v_ticket);
    assert v_claim ->> 'kind' = 'new_ticket', v_channel || ': the desk claims it';
    assert public.desk_claim_ticket_follow_up(v_ticket) is null, v_channel || ': claimed once';

    -- The desk's alert marks.
    update public.ticket_follow_ups set kyle_alert_attempted_at = now()
    where ticket_id = v_ticket and kyle_alert_attempted_at is null and kyle_alerted_at is null;
    assert found, v_channel || ': the alert attempt is recorded';
    update public.ticket_follow_ups set claimed_at = now() - interval '11 minutes' where ticket_id = v_ticket;
    v_claim := public.desk_claim_ticket_follow_up(v_ticket);
    assert v_claim ->> 'kyle_alert_attempted_at' is not null, v_channel || ': a resume sees the attempt';
  end loop;

  -- Text Tickets get theirs from the function that opens them.
  insert into public.tickets (organization_id, created_by, channel, title, description)
  values ('00000000-0000-0000-0000-0000000f3c01', null, 'text', 'Desk text', 'x')
  returning id into v_ticket;
  assert not exists (select 1 from public.ticket_follow_ups where ticket_id = v_ticket),
    'text: left to desk_convert_pending_texts';

  -- A transaction that rolls back leaves neither.
  begin
    insert into public.tickets (organization_id, created_by, channel, title, description)
    values ('00000000-0000-0000-0000-0000000f3c01', null, 'portal', 'Rolled back', 'x')
    returning id into v_ticket;
    raise exception 'undo' using errcode = 'P0001';
  exception when raise_exception then null;
  end;
  assert not exists (select 1 from public.ticket_follow_ups where ticket_id = v_ticket),
    'rollback: no follow-up';
end $$;
reset role;

-- 34b. A member's direct insert gets one too, without any access to it.
set role authenticated;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000f3b01","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000f3b01';
insert into public.tickets (organization_id, created_by, channel, title, description)
values ('00000000-0000-0000-0000-0000000f3c01', '00000000-0000-0000-0000-0000000f3b01',
  'text', 'Member insert', 'x');
do $$
begin
  begin
    perform 1 from public.ticket_follow_ups;
    assert false, 'member: reading follow-ups must be refused';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.ticket_follow_ups set done_at = now();
    assert false, 'member: closing follow-ups must be refused';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.tickets (organization_id, created_by, title, description)
    values ('00000000-0000-0000-0000-0000000f3c02', '00000000-0000-0000-0000-0000000f3b01', 'Not mine', 'x');
    assert false, 'member: another client''s Ticket must be refused';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
reset request.jwt.claims;
reset request.jwt.claim.sub;

do $$
begin
  assert (select f.kind from public.ticket_follow_ups f join public.tickets t on t.id = f.ticket_id
    where t.title = 'Member insert' and t.channel = 'portal') = 'new_ticket',
    'member insert: a follow-up is recorded';
  assert (select count(*) from public.ticket_follow_ups f join public.tickets t on t.id = f.ticket_id
    where t.organization_id in ('00000000-0000-0000-0000-0000000f3c01', '00000000-0000-0000-0000-0000000f3c02')) = 4,
    'one follow-up per new Ticket';

  assert not has_table_privilege('authenticated', 'public.ticket_follow_ups', 'select, insert, update, delete'),
    'authenticated has no access to follow-ups';
  assert not has_table_privilege('anon', 'public.ticket_follow_ups', 'select, insert, update, delete'),
    'anon has no access to follow-ups';
  assert not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'ticket_follow_ups'),
    'follow-ups have no RLS policy';
  assert not has_function_privilege('authenticated', 'public.record_new_ticket_follow_up()', 'execute'),
    'authenticated cannot call the trigger function';
  assert not has_function_privilege('anon', 'public.record_new_ticket_follow_up()', 'execute'),
    'anon cannot call the trigger function';
  assert (select prosecdef and proconfig = array['search_path=""'] from pg_proc
    where oid = 'public.record_new_ticket_follow_up()'::regprocedure),
    'the trigger function is security definer with a fixed search_path';
end $$;

-- 34c. A Ticket is never saved without its follow-up.
alter table public.ticket_follow_ups
  add constraint refuse_new_ticket_for_test check (kind <> 'new_ticket') not valid;
set role service_role;
do $$
begin
  begin
    insert into public.tickets (organization_id, created_by, channel, title, description)
    values ('00000000-0000-0000-0000-0000000f3c01', null, 'logged', 'No follow-up', 'x');
    assert false, 'atomic: the insert must fail';
  exception when check_violation then null;
  end;
  assert not exists (select 1 from public.tickets where title = 'No follow-up'), 'atomic: no Ticket';
end $$;
reset role;
alter table public.ticket_follow_ups drop constraint refuse_new_ticket_for_test;

\o
select 'ticket_desk database tests passed';
