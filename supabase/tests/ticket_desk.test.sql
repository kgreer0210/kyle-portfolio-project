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
  assert r.out_status = 'already_started', 'confirm: only once';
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

-- 26. Held texts (ADR-0003). A saved client's text that would open a
--     Ticket is held in one call, keyed by its MessageSid: the claim, the
--     held text, and its conversation. Under the per-client intake lock the
--     decision is made again: an active Ticket wins, then a waiting held
--     conversation, then a new one. Nothing opens a Ticket.
reset role;
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c005', 'Umbrella', 'umbrella'),
  ('00000000-0000-0000-0000-00000000c006', 'Soylent', 'soylent');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c005', 'Alice', '+14785550501'),
  ('00000000-0000-0000-0000-00000000c005', 'Bert', '+14785550502'),
  ('00000000-0000-0000-0000-00000000c006', 'Sol', '+14785550601'),
  ('00000000-0000-0000-0000-00000000c006', 'Lent', '+14785550602');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c005'::uuid;
  r record;
  v_conversation uuid;
  v_number bigint;
begin
  select * into r from public.desk_hold_client_text(
    'SMhold1', '+14785550501', '2026-12-02 17:00Z', v_org, 'got it, thanks', '2026-11-29 17:00Z');
  assert r.out_status = 'held', 'hold: held, got ' || coalesce(r.out_status, 'null');
  assert r.out_is_new, 'hold: the first text starts a conversation';
  v_conversation := (r.out_conversation ->> 'id')::uuid;
  v_number := (r.out_conversation ->> 'number')::bigint;
  assert v_number is not null, 'hold: the database assigns the H number';
  assert r.out_conversation ->> 'state' = 'held', 'hold: state held';
  assert r.out_conversation -> 'organizations' ->> 'name' = 'Umbrella', 'hold: with the client''s name';
  assert r.out_held_text ->> 'body' = 'got it, thanks', 'hold: returns the held text';
  assert r.out_held_text ->> 'from_number' = '+14785550501', 'hold: with its sender';
  assert (select h.held_conversation_id from public.held_texts h
          join public.inbound_texts i on i.id = h.inbound_text_id
          where i.provider_message_id = 'SMhold1') = v_conversation,
    'hold: the held text links its inbound text claim';
  assert not exists (select 1 from public.tickets where organization_id = v_org), 'hold: no Ticket opened';

  -- A later text from another of the client's numbers joins it.
  select * into r from public.desk_hold_client_text(
    'SMhold2', '+14785550502', '2026-12-05 09:00Z', v_org, 'Bert: also the hours', '2026-12-02 09:00Z');
  assert r.out_status = 'held' and not r.out_is_new, 'hold: a later text joins the conversation';
  assert (r.out_conversation ->> 'id')::uuid = v_conversation, 'hold: the same conversation';
  assert (r.out_conversation ->> 'number')::bigint = v_number, 'hold: the same H number';
  assert (select array_agg(body order by received_at) from public.held_texts where held_conversation_id = v_conversation)
    = array['got it, thanks', 'Bert: also the hours'], 'hold: both texts, in order';

  -- A retried MessageSid records nothing.
  select * into r from public.desk_hold_client_text(
    'SMhold2', '+14785550502', '2026-12-05 09:00:05Z', v_org, 'Bert: also the hours', '2026-12-02 09:00:05Z');
  assert r.out_status = 'duplicate', 'hold retry: duplicate';
  assert (select count(*) from public.held_texts where held_conversation_id = v_conversation) = 2,
    'hold retry: nothing new';

  -- A number no longer saved to the client: rerouted, nothing written.
  select * into r from public.desk_hold_client_text(
    'SMhold3', '+14785550601', '2026-12-05 09:01Z', v_org, 'wrong client', '2026-12-02 09:01Z');
  assert r.out_status = 'rerouted', 'hold: rerouted when the number is another client''s';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMhold3'),
    'hold rerouted: nothing claimed';
end $$;
reset role;

-- An active Ticket wins over a waiting held conversation.
insert into public.tickets (id, organization_id, created_by, channel, status, title, description, last_activity_at)
values ('00000000-0000-0000-0000-0000000000e1'::uuid, '00000000-0000-0000-0000-00000000c005', null,
  'text', 'open', 'Active', 'active', '2026-12-05 08:00Z');
set role service_role;
do $$
declare
  r record;
begin
  select * into r from public.desk_hold_client_text(
    'SMhold4', '+14785550501', '2026-12-05 10:00Z', '00000000-0000-0000-0000-00000000c005',
    'about the active one', '2026-12-02 10:00Z');
  assert r.out_status = 'join', 'hold: an active Ticket wins, got ' || coalesce(r.out_status, 'null');
  assert (r.out_ticket ->> 'id')::uuid = '00000000-0000-0000-0000-0000000000e1', 'hold: joins that Ticket';
  assert not exists (select 1 from public.inbound_texts where provider_message_id = 'SMhold4'),
    'hold join: nothing claimed';
end $$;
reset role;
delete from public.tickets where id = '00000000-0000-0000-0000-0000000000e1';

-- A settled conversation isn't joined: the next text starts a new one.
update public.held_conversations set state = 'ignored', ignored_at = '2026-12-05 11:00Z'
where organization_id = '00000000-0000-0000-0000-00000000c005';
set role service_role;
do $$
declare
  r record;
begin
  select * into r from public.desk_hold_client_text(
    'SMhold5', '+14785550501', '2026-12-05 12:00Z', '00000000-0000-0000-0000-00000000c005',
    'one more thing', '2026-12-02 12:00Z');
  assert r.out_status = 'held' and r.out_is_new, 'hold: after a settled one, a new conversation';
  assert (select count(*) from public.held_conversations
          where organization_id = '00000000-0000-0000-0000-00000000c005') = 2, 'hold: two conversations';
end $$;
reset role;

-- At most one waiting conversation per client.
do $$
begin
  insert into public.held_conversations (organization_id) values ('00000000-0000-0000-0000-00000000c005');
  assert false, 'held: a second waiting conversation for one client must be refused';
exception when unique_violation then null;
end $$;

-- 26b. The H number is assigned only by the database and never changes.
set role service_role;
do $$
declare
  v_id uuid;
  v_number bigint;
begin
  insert into public.held_conversations (organization_id, number)
  values ('00000000-0000-0000-0000-00000000c006', 999999)
  returning id, number into v_id, v_number;
  assert v_number <> 999999, 'held number: a supplied number is overwritten';
  begin
    update public.held_conversations set number = 999999 where id = v_id;
    assert false, 'held number: a change must be refused';
  exception when insufficient_privilege then null;
  end;
  begin
    perform nextval('public.held_conversations_number_seq');
    assert false, 'held number: the service role can''t use the sequence';
  exception when insufficient_privilege then null;
  end;
  delete from public.held_conversations where id = v_id;
end $$;
reset role;
do $$
declare
  v_id uuid;
begin
  -- Even the owner (no privilege check) is stopped by the trigger.
  insert into public.held_conversations (organization_id)
  values ('00000000-0000-0000-0000-00000000c006') returning id into v_id;
  begin
    update public.held_conversations set number = number + 1000 where id = v_id;
    assert false, 'held number: the trigger refuses a change';
  exception when insufficient_privilege then null;
  end;
  delete from public.held_conversations where id = v_id;
end $$;

-- 26c. Held texts are admin-only: admins read, only the service role
--      writes, clients and anon read nothing.
set role authenticated;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1';
do $$
begin
  assert (select count(*) from public.held_conversations) >= 2, 'held RLS: an admin reads conversations';
  assert (select count(*) from public.held_texts) >= 3, 'held RLS: an admin reads held texts';
end $$;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000b1","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
do $$
begin
  assert (select count(*) from public.held_conversations) = 0, 'held RLS: a client reads no conversations';
  assert (select count(*) from public.held_texts) = 0, 'held RLS: a client reads no held texts';
end $$;
reset role;
do $$
begin
  assert not has_table_privilege('authenticated', 'public.held_conversations', 'insert'),
    'authenticated cannot insert held conversations';
  assert not has_table_privilege('authenticated', 'public.held_conversations', 'update'),
    'authenticated cannot update held conversations';
  assert not has_table_privilege('authenticated', 'public.held_texts', 'insert'),
    'authenticated cannot insert held texts';
  assert not has_table_privilege('anon', 'public.held_conversations', 'select'),
    'anon cannot read held conversations';
  assert not has_table_privilege('anon', 'public.held_texts', 'select'),
    'anon cannot read held texts';
  assert has_table_privilege('service_role', 'public.held_texts', 'insert'),
    'service_role writes held texts';
  assert not has_function_privilege('authenticated',
    'public.desk_hold_client_text(text, text, timestamptz, uuid, text, timestamptz)', 'execute'),
    'authenticated cannot hold texts';
  assert not has_function_privilege('anon',
    'public.desk_hold_client_text(text, text, timestamptz, uuid, text, timestamptz)', 'execute'),
    'anon cannot hold texts';
  assert has_function_privilege('service_role',
    'public.desk_hold_client_text(text, text, timestamptz, uuid, text, timestamptz)', 'execute'),
    'service_role can hold texts';
end $$;

-- 26d. The shared schema later held-text work builds on: an alert is about
--      exactly one subject, the reply log takes the new outcomes and
--      reasons, and follow-ups take the approval kind.
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000000e2'::uuid, '00000000-0000-0000-0000-00000000c005', null,
  'text', 'open', 'Approved', 'approved');
set role service_role;
do $$
declare
  v_conversation uuid := (select id from public.held_conversations
                          where organization_id = '00000000-0000-0000-0000-00000000c005' and state = 'held');
begin
  insert into public.relay_alerts (held_conversation_id, body, provider_message_id)
  values (v_conversation, '[held H1 Umbrella] one more thing', 'SMheldalert1');
  begin
    insert into public.relay_alerts (ticket_id, held_conversation_id, body)
    values ('00000000-0000-0000-0000-0000000000f6', v_conversation, 'two subjects');
    assert false, 'relay alert: two subjects must be refused';
  exception when check_violation then null;
  end;
  insert into public.relay_replies (provider_message_id, body, outcome, held_conversation_id)
  values ('SMheldok', '#ok', 'approved', v_conversation),
         ('SMheldanswer', 'open till 5', 'answered', v_conversation);
  insert into public.relay_replies (provider_message_id, body, outcome, reason, held_conversation_id)
  values ('SMheldno1', 'hi', 'rejected', 'held_ignored', v_conversation),
         ('SMheldno2', 'hi', 'rejected', 'held_not_sendable', v_conversation),
         ('SMheldno3', '#ok', 'rejected', 'not_held_alert', null),
         ('SMheldno4', '#H999 hi', 'rejected', 'unknown_held', null),
         ('SMheldno5', '#ok', 'rejected', 'held_not_supported', v_conversation);
  insert into public.ticket_follow_ups (ticket_id, kind)
  values ('00000000-0000-0000-0000-0000000000e2', 'approval');
end $$;
reset role;

-- 26e. The race itself: two texts from two numbers of one client, the
--      first's transaction still open (it holds the intake lock); the
--      second waits for it and joins the same conversation.
begin;
set local role service_role;
select out_status from public.desk_hold_client_text(
  'SMholdrace1', '+14785550601', '2026-12-02 18:00Z',
  '00000000-0000-0000-0000-00000000c006', 'Sol: thanks', '2026-11-29 18:00Z') \g /dev/null
select dblink_connect('racer6', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer6', $q$
  select out_status, out_is_new from public.desk_hold_client_text(
    'SMholdrace2', '+14785550602', '2026-12-02 18:00:01Z',
    '00000000-0000-0000-0000-00000000c006'::uuid, 'Lent: thanks too', '2026-11-29 18:00:01Z')
$q$) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer6') = 1, 'hold race: the second text waits for the client''s intake lock';
end $$;
commit;
do $$
declare
  v_status text;
  v_new boolean;
begin
  select s, n into v_status, v_new from dblink_get_result('racer6') as x(s text, n boolean);
  assert v_status = 'held' and not v_new, 'hold race: the second text joins the first''s conversation';
  assert (select count(*) from public.held_conversations
          where organization_id = '00000000-0000-0000-0000-00000000c006') = 1, 'hold race: one conversation';
end $$;
select dblink_disconnect('racer6') \g /dev/null

-- 27. Answering a held text by SMS (#179). The answer is authorized like a
--     Ticket text, for the number that last texted in the conversation, and
--     keyed by Kyle's reply so a retry never sends twice; the answer, its
--     log row and the state commit together.
reset role;
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c007', 'Vandelay', 'vandelay');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c007', 'Peter', '+14785550701'),
  ('00000000-0000-0000-0000-00000000c007', 'Milton', '+14785550702');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c007'::uuid;
  v_conversation uuid;
  r record;
  v_outbound uuid;
  v_answered_at timestamptz;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SManswer1', '+14785550701', '2026-12-03 09:00Z', v_org, 'open Saturday?', '2026-11-30 09:00Z');
  perform public.desk_hold_client_text(
    'SManswer2', '+14785550702', '2026-12-03 09:05Z', v_org, 'and Sunday?', '2026-11-30 09:05Z');

  -- The wrong client, or an unknown conversation, is refused.
  select * into r from public.desk_authorize_held_answer(
    v_conversation, '00000000-0000-0000-0000-00000000c005', 'SMkans0', '2026-12-03 10:00Z');
  assert r.out_status = 'wrong_client', 'answer auth: another client is refused, got ' || r.out_status;
  select * into r from public.desk_authorize_held_answer(
    gen_random_uuid(), v_org, 'SMkans0', '2026-12-03 10:00Z');
  assert r.out_status = 'wrong_client', 'answer auth: an unknown conversation is refused';

  -- Authorized for the number that texted last.
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkans1', '2026-12-03 10:00Z');
  assert r.out_status = 'authorized', 'answer auth: authorized, got ' || r.out_status;
  assert r.out_to_number = '+14785550702', 'answer auth: to the number that texted last';
  v_outbound := r.out_outbound_id;
  assert (select kind from public.outbound_client_texts where id = v_outbound) = 'answer',
    'answer auth: recorded as an answer';
  assert (select held_conversation_id from public.outbound_client_texts where id = v_outbound) = v_conversation,
    'answer auth: linked to its conversation';

  -- The same reply again: the earlier send, nothing new.
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkans1', '2026-12-03 10:00Z');
  assert r.out_status = 'resumed' and r.out_outbound_id = v_outbound and r.out_outcome = 'authorized',
    'answer auth: a retry resumes the earlier send';
  assert (select count(*) from public.outbound_client_texts where relay_provider_message_id = 'SMkans1') = 1,
    'answer auth: one send per reply';

  -- The re-check right before the send works on an answer.
  select * into r from public.desk_confirm_client_text(v_outbound, '00000000-0000-0000-0000-00000000c005');
  assert r.out_status = 'wrong_client', 'answer confirm: another client is refused';
  select * into r from public.desk_confirm_client_text(v_outbound, v_org);
  assert r.out_status = 'confirmed' and r.out_to_number = '+14785550702', 'answer confirm: confirmed';
  assert (select outcome from public.outbound_client_texts where id = v_outbound) = 'sending',
    'answer confirm: the reservation';
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkans1', '2026-12-03 10:01Z');
  assert r.out_status = 'resumed' and r.out_outcome = 'sending', 'answer auth: a retry sees it was being sent';

  -- The answer, its log row and the state, in one call.
  assert public.desk_answer_held_conversation(
    'SMkans1', '#H1 Yes, 9 to 1.', '2026-12-03 10:01Z', v_conversation, 'Yes, 9 to 1.', v_outbound,
    '2026-12-03 10:01Z') = 'answered', 'answer: recorded';
  assert (select state from public.held_conversations where id = v_conversation) = 'answered',
    'answer: the conversation is answered';
  assert (select outcome from public.relay_replies where provider_message_id = 'SMkans1') = 'answered',
    'answer: the reply is logged answered';
  assert (select held_conversation_id from public.relay_replies where provider_message_id = 'SMkans1') = v_conversation,
    'answer: the log row names the conversation';
  assert (select body from public.held_answers where held_conversation_id = v_conversation) = 'Yes, 9 to 1.',
    'answer: the answer is kept with the conversation';
  assert (select outbound_client_text_id from public.held_answers where held_conversation_id = v_conversation) = v_outbound,
    'answer: linked to its send';

  -- A retried MessageSid writes nothing.
  assert public.desk_answer_held_conversation(
    'SMkans1', '#H1 Yes, 9 to 1.', '2026-12-03 10:01Z', v_conversation, 'Yes, 9 to 1.', v_outbound,
    '2026-12-03 10:01Z') = 'duplicate', 'answer: a retry is a duplicate';
  assert (select count(*) from public.held_answers where held_conversation_id = v_conversation) = 1,
    'answer: one answer per reply';

  -- An answered conversation can be answered again; it keeps its first time.
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkans3', '2026-12-03 11:00Z');
  assert r.out_status = 'authorized', 'answer auth: an answered conversation can be answered again';
  assert public.desk_answer_held_conversation(
    'SMkans3', 'And closed Sundays.', '2026-12-03 11:00Z', v_conversation, 'And closed Sundays.',
    r.out_outbound_id, '2026-12-03 11:00Z') = 'answered', 'answer: a second answer';
  select answered_at into v_answered_at from public.held_conversations where id = v_conversation;
  assert v_answered_at = '2026-12-03 10:01Z', 'answer: answered_at keeps the first answer';
  assert (select count(*) from public.held_answers where held_conversation_id = v_conversation) = 2,
    'answer: both answers are kept';
end $$;
reset role;

-- Not sendable: texting off, opted out, removed; and a settled conversation.
update public.contact_phone_numbers set texting_enabled = false where phone_e164 = '+14785550702';
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c007'::uuid;
  v_conversation uuid := (select id from public.held_conversations
                          where organization_id = '00000000-0000-0000-0000-00000000c007');
  r record;
begin
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkans4', '2026-12-03 12:00Z');
  assert r.out_status = 'texting_off', 'answer auth: texting off, got ' || r.out_status;
  assert not exists (select 1 from public.outbound_client_texts where relay_provider_message_id = 'SMkans4'),
    'answer auth: nothing recorded when refused';
end $$;
reset role;
update public.contact_phone_numbers set texting_enabled = true where phone_e164 = '+14785550702';
insert into public.sms_consents (phone_e164, consent, method, keyword, occurred_at)
values ('+14785550702', false, 'sms_keyword', 'STOP', '2026-12-03 12:00Z');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c007'::uuid;
  v_conversation uuid := (select id from public.held_conversations
                          where organization_id = '00000000-0000-0000-0000-00000000c007');
  r record;
begin
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkans5', '2026-12-03 12:01Z');
  assert r.out_status = 'opted_out', 'answer auth: opted out, got ' || r.out_status;
end $$;
reset role;
delete from public.contact_phone_numbers where phone_e164 = '+14785550702';
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c007'::uuid;
  v_conversation uuid := (select id from public.held_conversations
                          where organization_id = '00000000-0000-0000-0000-00000000c007');
  r record;
begin
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkans6', '2026-12-03 12:02Z');
  assert r.out_status = 'not_client_number', 'answer auth: a removed number, got ' || r.out_status;
end $$;
reset role;
update public.held_conversations set state = 'ignored', ignored_at = '2026-12-03 13:00Z'
where organization_id = '00000000-0000-0000-0000-00000000c007';
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c007'::uuid;
  v_conversation uuid := (select id from public.held_conversations
                          where organization_id = '00000000-0000-0000-0000-00000000c007');
  r record;
begin
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkans7', '2026-12-03 13:01Z');
  assert r.out_status = 'settled', 'answer auth: an ignored conversation is settled, got ' || r.out_status;
  -- An answer send always names its conversation and Kyle's reply.
  begin
    insert into public.outbound_client_texts (organization_id, to_number, kind, authorized_at, held_conversation_id)
    values (v_org, '+14785550701', 'answer', now(), v_conversation);
    assert false, 'outbound: an answer without its reply must be refused';
  exception when check_violation then null;
  end;
end $$;
reset role;

-- 27b. Held answers are admin-only; the functions are service-role only.
set role authenticated;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000a1","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1';
do $$
begin
  assert (select count(*) from public.held_answers) = 2, 'held answers RLS: an admin reads them';
end $$;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000000b1","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
do $$
begin
  assert (select count(*) from public.held_answers) = 0, 'held answers RLS: a client reads none';
end $$;
reset role;
do $$
begin
  assert not has_table_privilege('authenticated', 'public.held_answers', 'insert'),
    'authenticated cannot insert held answers';
  assert not has_table_privilege('anon', 'public.held_answers', 'select'), 'anon cannot read held answers';
  assert not has_function_privilege('authenticated',
    'public.desk_authorize_held_answer(uuid, uuid, text, timestamptz, text, text)', 'execute'),
    'authenticated cannot authorize answers';
  assert not has_function_privilege('anon',
    'public.desk_answer_held_conversation(text, text, timestamptz, uuid, text, uuid, timestamptz, uuid, boolean)', 'execute'),
    'anon cannot record answers';
  assert not has_function_privilege('authenticated',
    'public.desk_answer_held_conversation(text, text, timestamptz, uuid, text, uuid, timestamptz, uuid, boolean)', 'execute'),
    'authenticated cannot record answers';
  assert has_function_privilege('service_role',
    'public.desk_answer_held_conversation(text, text, timestamptz, uuid, text, uuid, timestamptz, uuid, boolean)', 'execute'),
    'service_role records answers';
end $$;

-- 28. Approving a held conversation (#178): one Text Ticket from every
--     held text, oldest first, with its follow-up and the reply's log row,
--     in one transaction; a retry or a second `#ok` opens nothing more.
reset role;
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c00a', 'Wayne', 'wayne'),
  ('00000000-0000-0000-0000-00000000c00b', 'Stark', 'stark');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c00a', 'Peter', '+14785551001'),
  ('00000000-0000-0000-0000-00000000c00a', 'Milton', '+14785551002'),
  ('00000000-0000-0000-0000-00000000c00b', 'Gavin', '+14785551101');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c00a'::uuid;
  r record;
  v_conversation uuid;
  v_first uuid;
  v_ticket uuid;
  v_titles jsonb;
begin
  perform public.desk_hold_client_text('SMok1', '+14785551001', '2026-12-03 09:00Z', v_org,
    'The printer is jammed', '2026-11-30 09:00Z');
  perform public.desk_hold_client_text('SMok2', '+14785551001', '2026-12-03 09:05Z', v_org,
    'Paper everywhere', '2026-11-30 09:05Z');
  perform public.desk_hold_client_text('SMok3', '+14785551002', '2026-12-03 09:10Z', v_org,
    'Milton: also my stapler', '2026-11-30 09:10Z');
  select id into v_conversation from public.held_conversations where organization_id = v_org;
  select id into v_first from public.held_texts where inbound_text_id =
    (select id from public.inbound_texts where provider_message_id = 'SMok1');
  v_titles := jsonb_build_object(v_first::text, 'The printer is jammed (title)');

  select * into r from public.desk_approve_held_conversation(
    v_conversation, 'SMkyleok1', '#ok on it', '2026-12-03 10:00Z', null, v_titles,
    '00000000-0000-0000-0000-0000000000a1', 'on it', '2026-12-03 10:00Z');
  assert r.out_status = 'approved', 'approve: approved';
  v_ticket := (r.out_ticket ->> 'id')::uuid;
  assert r.out_ticket -> 'organizations' ->> 'name' = 'Wayne', 'approve: returns the Ticket with its client';
  assert (select count(*) from public.tickets where organization_id = v_org) = 1, 'approve: one Ticket';
  assert (select channel from public.tickets where id = v_ticket) = 'text', 'approve: a Text Ticket';
  assert (select created_by from public.tickets where id = v_ticket) is null, 'approve: no author';
  assert (select title from public.tickets where id = v_ticket) = 'The printer is jammed (title)',
    'approve: the oldest text''s title';
  assert (select description from public.tickets where id = v_ticket) = 'The printer is jammed',
    'approve: the oldest text opens it';
  assert (select array_agg(body order by created_at) from public.ticket_messages
          where ticket_id = v_ticket and author_id is null)
         = array['Paper everywhere', 'Milton: also my stapler'], 'approve: later texts join, oldest first';
  assert (select body from public.ticket_messages where id = r.out_reply_message_id) = 'on it',
    'approve: Kyle''s words are his message';
  assert (select visibility from public.ticket_messages where id = r.out_reply_message_id) = 'public',
    'approve: Kyle''s words are public';
  assert (select count(*) from public.inbound_texts
          where provider_message_id in ('SMok1', 'SMok2', 'SMok3') and ticket_id = v_ticket) = 3,
    'approve: every inbound text links the Ticket';
  assert (select opens_ticket and message_id is null from public.inbound_texts
          where provider_message_id = 'SMok1'), 'approve: the oldest opens it';
  assert (select count(*) from public.inbound_texts
          where provider_message_id in ('SMok2', 'SMok3') and not opens_ticket and message_id is not null) = 2,
    'approve: the rest link their messages';
  assert (select state = 'approved' and ticket_id = v_ticket and approved_at is not null
            and settled_by is null
          from public.held_conversations where id = v_conversation), 'approve: conversation approved';
  assert (select outcome = 'approved' and ticket_id = v_ticket and message_id = r.out_reply_message_id
            and held_conversation_id = v_conversation
          from public.relay_replies where provider_message_id = 'SMkyleok1'), 'approve: reply logged';
  assert (select kind = 'approval' and reply_message_id = r.out_reply_message_id
            and kyle_alerted_at is null and done_at is null
          from public.ticket_follow_ups where ticket_id = v_ticket), 'approve: follow-up owes the alert';

  -- A retried MessageSid: nothing more.
  select * into r from public.desk_approve_held_conversation(
    v_conversation, 'SMkyleok1', '#ok on it', '2026-12-03 10:00Z', null, v_titles,
    '00000000-0000-0000-0000-0000000000a1', 'on it', '2026-12-03 10:01Z');
  assert r.out_status = 'duplicate', 'approve retry: duplicate';

  -- A second `#ok`: its row is logged, but nothing opens.
  select * into r from public.desk_approve_held_conversation(
    v_conversation, 'SMkyleok2', '#ok', '2026-12-03 10:02Z', null, '{}'::jsonb,
    '00000000-0000-0000-0000-0000000000a1', null, '2026-12-03 10:02Z');
  assert r.out_status = 'already_approved', 'approve again: already approved';
  assert (r.out_ticket ->> 'id')::uuid = v_ticket, 'approve again: the same Ticket';
  assert (select count(*) from public.tickets where organization_id = v_org) = 1, 'approve again: one Ticket';
  assert (select outcome = 'approved' and ticket_id = v_ticket
          from public.relay_replies where provider_message_id = 'SMkyleok2'), 'approve again: logged';
  assert (select count(*) from public.ticket_messages where ticket_id = v_ticket) = 3,
    'approve again: no messages added';

  -- A later text from the client joins the new Ticket.
  select * into r from public.desk_hold_client_text('SMok4', '+14785551001', '2026-12-03 11:00Z', v_org,
    'any news?', '2026-11-30 11:00Z');
  assert r.out_status = 'join' and (r.out_ticket ->> 'id')::uuid = v_ticket, 'after approval: a text joins';
end $$;

-- 28b. An admin approval: no reply row; the follow-up owes no alert.
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c00b'::uuid;
  r record;
  v_conversation uuid;
begin
  perform public.desk_hold_client_text('SMok8', '+14785551101', '2026-12-03 09:00Z', v_org,
    'Please reset my password', '2026-11-30 09:00Z');
  select id into v_conversation from public.held_conversations where organization_id = v_org;
  select * into r from public.desk_approve_held_conversation(
    v_conversation, null, null, null, '00000000-0000-0000-0000-0000000000a1', '{}'::jsonb,
    null, null, '2026-12-03 10:00Z');
  assert r.out_status = 'approved', 'admin approve: approved';
  assert (select title from public.tickets where id = (r.out_ticket ->> 'id')::uuid) = 'Text message',
    'admin approve: a missing title falls back';
  assert (select settled_by from public.held_conversations where id = v_conversation)
         = '00000000-0000-0000-0000-0000000000a1', 'admin approve: who settled it';
  assert (select kyle_alerted_at is not null and reply_message_id is null
          from public.ticket_follow_ups where ticket_id = (r.out_ticket ->> 'id')::uuid),
    'admin approve: no alert owed';
  assert (select count(*) from public.relay_replies where held_conversation_id = v_conversation) = 0,
    'admin approve: no reply row';
end $$;
reset role;

-- 28c. Answered and ignored conversations open nothing and log nothing.
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c00c', 'Kramerica', 'kramerica');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c00c', 'Art', '+14785551201');
set role service_role;
select public.desk_hold_client_text('SMok9', '+14785551201', '2026-12-03 09:00Z',
  '00000000-0000-0000-0000-00000000c00c', 'thanks!', '2026-11-30 09:00Z') \g /dev/null
reset role;
do $$
declare
  v_conversation uuid := (select id from public.held_conversations
                          where organization_id = '00000000-0000-0000-0000-00000000c00c');
  v_state text;
  r record;
begin
  foreach v_state in array array['answered', 'ignored'] loop
    update public.held_conversations
    set state = v_state, answered_at = now(), ignored_at = now()
    where id = v_conversation;
    set local role service_role;
    select * into r from public.desk_approve_held_conversation(
      v_conversation, 'SMkyleok9' || v_state, '#ok', '2026-12-03 10:00Z', null, '{}'::jsonb,
      '00000000-0000-0000-0000-0000000000a1', null, '2026-12-03 10:00Z');
    reset role;
    assert r.out_status = v_state, format('approve %s: %s', v_state, v_state);
    assert (select count(*) from public.tickets
            where organization_id = '00000000-0000-0000-0000-00000000c00c') = 0,
      format('approve %s: no Ticket', v_state);
    assert (select count(*) from public.relay_replies where provider_message_id = 'SMkyleok9' || v_state) = 0,
      format('approve %s: nothing logged', v_state);
  end loop;
  -- The desk logs the rejection itself.
  insert into public.relay_replies (provider_message_id, body, outcome, reason, held_conversation_id)
  values ('SMkyleok9', '#ok', 'rejected', 'held_answered', v_conversation);
end $$;

-- 28d. Only the service role approves.
do $$
begin
  assert not has_function_privilege('authenticated',
    'public.desk_approve_held_conversation(uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz)',
    'execute'), 'authenticated cannot approve held texts';
  assert not has_function_privilege('anon',
    'public.desk_approve_held_conversation(uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz)',
    'execute'), 'anon cannot approve held texts';
  assert has_function_privilege('service_role',
    'public.desk_approve_held_conversation(uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz)',
    'execute'), 'service_role approves held texts';
end $$;

-- 29. Ignoring a held conversation (#180): by a Relay reply, keyed by its
--     MessageSid and checked first, or by the admin with no reply row. An
--     approved or answered conversation is left as it is.
reset role;
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c00d', 'Bluth', 'bluth'),
  ('00000000-0000-0000-0000-00000000c00e', 'Dunder', 'dunder'),
  ('00000000-0000-0000-0000-00000000c00f', 'Prestige', 'prestige');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c00d', 'Bill', '+14785551301'),
  ('00000000-0000-0000-0000-00000000c00e', 'Gavin B', '+14785551401'),
  ('00000000-0000-0000-0000-00000000c00f', 'Richard', '+14785551501');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c00d'::uuid;
  r record;
  v_conversation uuid;
  v_result text;
begin
  perform public.desk_hold_client_text('SMign1', '+14785551301', '2026-12-03 09:00Z', v_org,
    'got it, thanks', '2026-11-30 09:00Z');
  select id into v_conversation from public.held_conversations where organization_id = v_org;

  v_result := public.desk_ignore_held_conversation(
    v_conversation, 'SMkyleign1', 'IGNORE', '2026-12-03 10:00Z', null, '2026-12-03 10:00Z');
  assert v_result = 'ignored', 'ignore: ignored';
  assert (select state = 'ignored' and ignored_at = '2026-12-03 10:00Z' and settled_by is null
          from public.held_conversations where id = v_conversation), 'ignore: conversation ignored';
  assert (select outcome = 'ignored' and reason is null and held_conversation_id = v_conversation
            and ticket_id is null and body = 'IGNORE'
          from public.relay_replies where provider_message_id = 'SMkyleign1'), 'ignore: reply logged';
  assert (select count(*) from public.tickets where organization_id = v_org) = 0, 'ignore: no Ticket';

  -- A retried MessageSid changes nothing, whatever it is routed to now.
  v_result := public.desk_ignore_held_conversation(
    v_conversation, 'SMkyleign1', 'IGNORE', '2026-12-03 10:00Z', null, '2026-12-03 10:05Z');
  assert v_result = 'duplicate', 'ignore retry: duplicate';
  assert (select ignored_at from public.held_conversations where id = v_conversation) = '2026-12-03 10:00Z',
    'ignore retry: unchanged';
  assert (select count(*) from public.relay_replies where provider_message_id = 'SMkyleign1') = 1,
    'ignore retry: one row';

  -- Ignoring again is harmless and keeps the first time.
  v_result := public.desk_ignore_held_conversation(
    v_conversation, 'SMkyleign2', '#H1 IGNORE', '2026-12-03 10:10Z', null, '2026-12-03 10:10Z');
  assert v_result = 'ignored', 'ignore again: ignored';
  assert (select ignored_at from public.held_conversations where id = v_conversation) = '2026-12-03 10:00Z',
    'ignore again: keeps the first time';

  -- A later text from the client starts a new held conversation.
  select * into r from public.desk_hold_client_text('SMign2', '+14785551301', '2026-12-03 11:00Z', v_org,
    'one more thing', '2026-11-30 11:00Z');
  assert r.out_status = 'held' and r.out_is_new, 'after ignore: a new held conversation';
  assert (r.out_conversation ->> 'id')::uuid <> v_conversation, 'after ignore: not the ignored one';

  -- The admin's ignore: no reply row; who settled it is recorded.
  v_conversation := (r.out_conversation ->> 'id')::uuid;
  v_result := public.desk_ignore_held_conversation(
    v_conversation, null, null, null, '00000000-0000-0000-0000-0000000000a1', '2026-12-03 12:00Z');
  assert v_result = 'ignored', 'admin ignore: ignored';
  assert (select state = 'ignored' and settled_by = '00000000-0000-0000-0000-0000000000a1'
          from public.held_conversations where id = v_conversation), 'admin ignore: who settled it';
  assert (select count(*) from public.relay_replies where held_conversation_id = v_conversation) = 0,
    'admin ignore: no reply row';

  -- No such conversation: rejected, logged once.
  v_result := public.desk_ignore_held_conversation(
    gen_random_uuid(), 'SMkyleign3', 'IGNORE', '2026-12-03 13:00Z', null, '2026-12-03 13:00Z');
  assert v_result = 'not_found', 'ignore missing: not_found';
  assert (select outcome = 'rejected' and reason = 'unknown_held' and held_conversation_id is null
          from public.relay_replies where provider_message_id = 'SMkyleign3'), 'ignore missing: logged';
  v_result := public.desk_ignore_held_conversation(
    gen_random_uuid(), null, null, null, '00000000-0000-0000-0000-0000000000a1', '2026-12-03 13:00Z');
  assert v_result = 'not_found', 'admin ignore missing: not_found';
end $$;
reset role;

-- 29b. Approved and answered conversations are left as they are.
do $$
declare
  v_org uuid;
  v_conversation uuid;
  v_state text;
  v_result text;
  v_ticket uuid;
begin
  foreach v_state in array array['approved', 'answered'] loop
    v_org := case v_state when 'approved' then '00000000-0000-0000-0000-00000000c00e'::uuid
                          else '00000000-0000-0000-0000-00000000c00f'::uuid end;
    set local role service_role;
    perform public.desk_hold_client_text('SMign' || v_state, case v_state when 'approved'
      then '+14785551401' else '+14785551501' end, '2026-12-03 09:00Z', v_org, 'hello', '2026-11-30 09:00Z');
    reset role;
    select id into v_conversation from public.held_conversations where organization_id = v_org;
    v_ticket := null;
    if v_state = 'approved' then
      insert into public.tickets (organization_id, created_by, channel, title, description)
      values (v_org, null, 'text', 'hello', 'hello') returning id into v_ticket;
    end if;
    update public.held_conversations
    set state = v_state, ticket_id = v_ticket,
        approved_at = case v_state when 'approved' then now() end,
        answered_at = case v_state when 'answered' then now() end
    where id = v_conversation;

    set local role service_role;
    v_result := public.desk_ignore_held_conversation(
      v_conversation, 'SMkyleign' || v_state, 'IGNORE', '2026-12-03 10:00Z', null, '2026-12-03 10:00Z');
    assert v_result = v_state, format('ignore %s: %s', v_state, v_state);
    v_result := public.desk_ignore_held_conversation(
      v_conversation, null, null, null, '00000000-0000-0000-0000-0000000000a1', '2026-12-03 10:00Z');
    assert v_result = v_state, format('admin ignore %s: %s', v_state, v_state);
    reset role;
    assert (select state = v_state and ignored_at is null and settled_by is null
            from public.held_conversations where id = v_conversation), format('ignore %s: unchanged', v_state);
    assert (select outcome = 'rejected' and reason = 'held_settled' and held_conversation_id = v_conversation
              and ticket_id is not distinct from v_ticket
            from public.relay_replies where provider_message_id = 'SMkyleign' || v_state),
      format('ignore %s: logged rejected', v_state);
  end loop;
end $$;

-- 29c. A Relay ignore needs its reply text; only the service role ignores.
set role service_role;
do $$
begin
  begin
    perform public.desk_ignore_held_conversation(
      gen_random_uuid(), 'SMkyleign9', null, '2026-12-03 10:00Z', null, '2026-12-03 10:00Z');
    raise exception 'expected an error';
  exception when null_value_not_allowed then
    null;
  end;
end $$;
reset role;
do $$
begin
  assert not has_function_privilege('authenticated',
    'public.desk_ignore_held_conversation(uuid, text, text, timestamptz, uuid, timestamptz)', 'execute'),
    'authenticated cannot ignore held texts';
  assert not has_function_privilege('anon',
    'public.desk_ignore_held_conversation(uuid, text, text, timestamptz, uuid, timestamptz)', 'execute'),
    'anon cannot ignore held texts';
  assert has_function_privilege('service_role',
    'public.desk_ignore_held_conversation(uuid, text, text, timestamptz, uuid, timestamptz)', 'execute'),
    'service_role ignores held texts';
end $$;

-- 30. Held-answer council fixes. A retried answer stays on its own
--     conversation; a duplicate delivery sees the send already started; an
--     approve or ignore before the re-check stops the send; a client text
--     arriving mid-answer leaves the conversation held.
reset role;
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c008', 'Penetrode', 'penetrode'),
  ('00000000-0000-0000-0000-00000000c009', 'Pied Piper', 'pied-piper');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c008', 'Bill', '+14785550801'),
  ('00000000-0000-0000-0000-00000000c009', 'Gavin', '+14785550901');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c008'::uuid;
  v_other_org uuid := '00000000-0000-0000-0000-00000000c009'::uuid;
  v_conversation uuid;
  v_other uuid;
  r record;
  v_outbound uuid;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMcouncil1', '+14785550801', '2026-12-04 09:00Z', v_org, 'TPS reports?', '2026-12-01 09:00Z');
  select (out_conversation ->> 'id')::uuid into v_other from public.desk_hold_client_text(
    'SMcouncil2', '+14785550901', '2026-12-04 09:01Z', v_other_org, 'Nucleus?', '2026-12-01 09:01Z');

  -- 30a. The send remembers when it was authorized; a retry naming another
  --      conversation is refused and changes nothing.
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkcouncil1', '2026-12-04 10:00Z');
  assert r.out_status = 'authorized', 'council auth: authorized, got ' || r.out_status;
  v_outbound := r.out_outbound_id;
  select * into r from public.desk_authorize_held_answer(v_other, v_other_org, 'SMkcouncil1', '2026-12-04 10:00Z');
  -- (Round 2: it names the send's own conversation instead of 'wrong_client'.)
  assert r.out_status = 'other_conversation' and r.out_held_conversation_id = v_conversation,
    'council auth: another conversation is refused, got ' || r.out_status;
  assert (select held_conversation_id from public.outbound_client_texts where id = v_outbound) = v_conversation,
    'council auth: the send keeps its conversation';
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkcouncil1', '2026-12-04 10:00Z');
  assert r.out_status = 'resumed' and r.out_authorized_at = '2026-12-04 10:00Z' and r.out_sending_at is null,
    'council auth: a retry sees when it was authorized';

  -- 30b. A second confirmation finds the send already started, not the wrong client.
  select * into r from public.desk_confirm_client_text(v_outbound, v_org);
  assert r.out_status = 'confirmed', 'council confirm: confirmed';
  select * into r from public.desk_confirm_client_text(v_outbound, v_org);
  assert r.out_status = 'already_started', 'council confirm: a second confirm, got ' || r.out_status;
  assert (select outcome from public.outbound_client_texts where id = v_outbound) = 'sending',
    'council confirm: the send is left as it was';
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkcouncil1', '2026-12-04 10:00Z');
  assert r.out_status = 'resumed' and r.out_outcome = 'sending' and r.out_sending_at is not null,
    'council auth: a retry sees when the send started';

  -- 30d. A client text that arrives after the authorization keeps the
  --      conversation held; the answer and its log row are still kept.
  perform public.desk_hold_client_text(
    'SMcouncil3', '+14785550801', '2026-12-04 10:00:30Z', v_org, 'one more thing', '2026-12-01 10:00Z');
  assert public.desk_answer_held_conversation(
    'SMkcouncil1', 'Yes.', '2026-12-04 10:01Z', v_conversation, 'Yes.', v_outbound, '2026-12-04 10:01Z') = 'held',
    'council answer: a newer text keeps it held';
  assert (select state from public.held_conversations where id = v_conversation) = 'held',
    'council answer: still held';
  assert (select count(*) from public.held_answers where held_conversation_id = v_conversation) = 1,
    'council answer: the answer is kept';
  assert (select outcome from public.relay_replies where provider_message_id = 'SMkcouncil1') = 'answered',
    'council answer: the reply is logged';

  -- Without a newer text, the next answer marks it answered.
  select * into r from public.desk_authorize_held_answer(v_conversation, v_org, 'SMkcouncil2', '2026-12-04 11:00Z');
  assert public.desk_answer_held_conversation(
    'SMkcouncil2', 'Done.', '2026-12-04 11:00Z', v_conversation, 'Done.', r.out_outbound_id, '2026-12-04 11:00Z')
    = 'answered', 'council answer: answered once nothing newer arrived';
end $$;
reset role;

-- 30c. An approve or ignore that lands between the authorization and the
--      re-check stops the send.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c009'::uuid;
  v_conversation uuid := (select id from public.held_conversations where organization_id = '00000000-0000-0000-0000-00000000c009');
  v_state text;
  r record;
  v_outbound uuid;
begin
  foreach v_state in array array['approved', 'ignored'] loop
    select * into r from public.desk_authorize_held_answer(
      v_conversation, v_org, 'SMkcouncilrace' || v_state, '2026-12-04 12:00Z');
    assert r.out_status = 'authorized', format('council race %s: authorized, got %s', v_state, r.out_status);
    v_outbound := r.out_outbound_id;
    -- Settled meanwhile (as the approve or ignore would leave it).
    update public.held_conversations
    set state = v_state, approved_at = coalesce(approved_at, now()), ignored_at = coalesce(ignored_at, now())
    where id = v_conversation;
    select * into r from public.desk_confirm_client_text(v_outbound, v_org);
    assert r.out_status = 'revoked', format('council race %s: revoked, got %s', v_state, r.out_status);
    assert (select outcome from public.outbound_client_texts where id = v_outbound) = 'revoked',
      format('council race %s: the send is revoked', v_state);
    update public.held_conversations set state = 'held' where id = v_conversation;
  end loop;
end $$;
reset role;

-- 31. Council round 2. A newer held text is told by insertion order
--     (held_texts.seq), never by the app's received_at clock.
reset role;
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c010', 'Raviga', 'raviga');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c010', 'Monica', '+14785552001');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c010'::uuid;
  v_conversation uuid;
  r record;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr2order1', '+14785552001', '2026-12-04 10:00Z', v_org, 'first', '2026-12-01 10:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2order1', '2026-12-04 10:05Z', '#H1 Yes', 'Yes');
  assert r.out_status = 'authorized', 'r2 order: authorized, got ' || r.out_status;
  -- Arrives after the authorization, but its clock reads earlier.
  perform public.desk_hold_client_text(
    'SMr2order2', '+14785552001', '2026-12-04 09:00Z', v_org, 'second', '2026-12-01 09:00Z');
  assert public.desk_answer_held_conversation(
    'SMkr2order1', '#H1 Yes', '2026-12-04 10:06Z', v_conversation, 'Yes', r.out_outbound_id, '2026-12-04 10:06Z')
    = 'held', 'r2 order: a text inserted after the authorization keeps it held';
  -- The text recorded at authorization is the last one inserted, not the latest clock.
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2order2', '2026-12-04 10:07Z', '#H1 Ok', 'Ok');
  assert (select t.body from public.outbound_client_texts o join public.held_texts t on t.id = o.latest_held_text_id
          where o.id = r.out_outbound_id) = 'second', 'r2 order: the last inserted text is recorded';
end $$;
reset role;

-- 31b. Every Relay-reply write is fenced on the reply's MessageSid: while
--      an answer send for it is live (or went out), no other path writes
--      it; a send naming another conversation says which; a logged reply
--      can't authorize an answer.
reset role;
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c011', 'Aviato', 'aviato');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c011', 'Erlich', '+14785552101'),
  ('00000000-0000-0000-0000-00000000c011', 'Jian', '+14785552102');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000001f1'::uuid, '00000000-0000-0000-0000-00000000c011', null,
  'text', 'open', 'Logo', 'new logo');
insert into public.unmatched_texts (id, provider_message_id, from_number, body, received_at)
values ('00000000-0000-0000-0000-0000000002f1'::uuid, 'SMr2unmatched', '+14785552199', 'who?', '2026-12-04 08:00Z');
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c012', 'Bachmanity', 'bachmanity');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c012', 'Big Head', '+14785552201');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c011'::uuid;
  v_ticket uuid := '00000000-0000-0000-0000-0000000001f1'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_conversation uuid;
  v_other uuid;
  v_message uuid;
  r record;
  v_outbound uuid;
begin
  -- A joined text on the Ticket, so a split has something to move.
  select out_message_id into v_message from public.desk_append_client_text(
    'SMr2joined', '+14785552101', '2026-12-04 08:00Z', v_org, v_ticket, 'also the favicon');
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr2fence1', '+14785552102', '2026-12-04 08:01Z', v_org, 'hello?', '2026-12-04 08:00:30Z');

  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2fence', '2026-12-04 08:02Z', 'Hi!', 'Hi!');
  assert r.out_status = 'authorized', 'r2 fence: authorized, got ' || r.out_status;
  v_outbound := r.out_outbound_id;

  assert public.desk_post_relay_reply(
    'SMkr2fence', 'Hi!', '2026-12-04 08:02Z', v_ticket, v_kyle, 'Hi!', '2026-12-04 08:02Z') is null,
    'r2 fence: a post is refused while the answer send is live';
  assert (select count(*) from public.desk_split_text(
    'SMkr2fence', 'Hi!', '2026-12-04 08:02Z', v_message, v_ticket, 'Favicon', v_kyle, 'Hi!',
    '2026-12-04 08:02Z')) = 0, 'r2 fence: a split is refused';
  assert (select out_status from public.desk_approve_held_conversation(
    v_conversation, 'SMkr2fence', 'Hi!', '2026-12-04 08:02Z', null, '{}'::jsonb, null, null,
    '2026-12-04 08:02Z')) = 'duplicate', 'r2 fence: an approve is refused';
  assert public.desk_ignore_held_conversation(
    v_conversation, 'SMkr2fence', 'Hi!', '2026-12-04 08:02Z', null, '2026-12-04 08:02Z') = 'duplicate',
    'r2 fence: an ignore is refused';
  assert public.desk_ignore_unmatched_text_by_relay(
    'SMkr2fence', 'Hi!', '2026-12-04 08:02Z', '00000000-0000-0000-0000-0000000002f1'::uuid,
    '2026-12-04 08:02Z') = 'duplicate', 'r2 fence: an unmatched IGNORE is refused';
  assert public.desk_record_relay_reply(
    'SMkr2fence', 'Hi!', '2026-12-04 08:02Z', 'rejected', 'unconfirmed_alert', null, null, null, null) = false,
    'r2 fence: a rejection is refused';
  assert not exists (select 1 from public.relay_replies where provider_message_id = 'SMkr2fence'),
    'r2 fence: nothing logged';
  assert (select state from public.held_conversations where id = v_conversation) = 'held',
    'r2 fence: the conversation is untouched';
  assert (select outcome from public.unmatched_texts where id = '00000000-0000-0000-0000-0000000002f1') = 'pending',
    'r2 fence: the unmatched text is untouched';

  -- Another conversation: the send names its own.
  select (out_conversation ->> 'id')::uuid into v_other from public.desk_hold_client_text(
    'SMr2fence2', '+14785552201', '2026-12-04 08:03Z', '00000000-0000-0000-0000-00000000c012'::uuid,
    'yo', '2026-12-04 08:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_other, '00000000-0000-0000-0000-00000000c012'::uuid, 'SMkr2fence', '2026-12-04 08:03Z', 'Hi!', 'Hi!');
  assert r.out_status = 'other_conversation' and r.out_held_conversation_id = v_conversation,
    'r2 fence: another conversation names the send''s own, got ' || r.out_status;

  -- The answer path itself still records it; then the reply is logged.
  perform public.desk_confirm_client_text(v_outbound, v_org);
  assert public.desk_answer_held_conversation(
    'SMkr2fence', 'Hi!', '2026-12-04 08:04Z', v_conversation, 'Hi!', v_outbound, '2026-12-04 08:04Z')
    = 'answered', 'r2 fence: the answer records';
  select * into r from public.desk_authorize_held_answer(
    v_other, '00000000-0000-0000-0000-00000000c012'::uuid, 'SMkr2fence', '2026-12-04 08:05Z', 'Hi!', 'Hi!');
  assert r.out_status = 'duplicate', 'r2 fence: a logged reply authorizes nothing, got ' || r.out_status;

  -- A revoked send is no claim: the reply can go where its new state says.
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2revoked', '2026-12-04 08:06Z', 'Ok', 'Ok');
  perform set_config('desk_test.revoked_outbound', r.out_outbound_id::text, false);
end $$;
reset role;
update public.contact_phone_numbers set texting_enabled = false where phone_e164 = '+14785552102';
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c011'::uuid;
  v_conversation uuid := (select held_conversation_id from public.outbound_client_texts
    where relay_provider_message_id = 'SMkr2revoked');
begin
  assert (select out_status from public.desk_confirm_client_text(
    current_setting('desk_test.revoked_outbound')::uuid, v_org)) = 'texting_off',
    'r2 fence: revoked at the re-check';
  assert public.desk_record_relay_reply(
    'SMkr2revoked', 'Ok', '2026-12-04 08:06Z', 'rejected', 'held_not_sendable', null, null, null, v_conversation),
    'r2 fence: a revoked send lets the rejection be logged';
  assert not public.desk_record_relay_reply(
    'SMkr2revoked', 'Ok', '2026-12-04 08:06Z', 'rejected', 'held_not_sendable', null, null, null, v_conversation),
    'r2 fence: logged once';
end $$;
reset role;
update public.contact_phone_numbers set texting_enabled = true where phone_e164 = '+14785552102';

-- 31c. A send this attempt never confirmed is given back (released, kept
--      bound to its conversation; council round 3), so the reply's next
--      delivery authorizes it again; a confirmed one is kept.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c011'::uuid;
  v_conversation uuid := (select id from public.held_conversations
    where organization_id = '00000000-0000-0000-0000-00000000c011' order by number desc limit 1);
  r record;
  v_first uuid;
begin
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2release', '2026-12-04 08:10Z', 'Sure', 'Sure');
  v_first := r.out_outbound_id;
  assert public.desk_release_held_answer(v_first), 'r2 release: released';
  assert (select outcome from public.outbound_client_texts where id = v_first) = 'released',
    'r2 release: kept, marked released';
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2release', '2026-12-04 08:10:05Z', 'Sure', 'Sure');
  assert r.out_status = 'authorized' and r.out_outbound_id = v_first,
    'r2 release: authorized again in place, got ' || r.out_status;
  perform public.desk_confirm_client_text(r.out_outbound_id, v_org);
  assert not public.desk_release_held_answer(r.out_outbound_id), 'r2 release: a confirmed send is kept';
  assert (select outcome from public.outbound_client_texts where id = r.out_outbound_id) = 'sending',
    'r2 release: still sending';
end $$;
reset role;

-- 31d. The daily backstop: a stale answer send with no log row is revoked
--      (never confirmed) or recorded as uncertain (cut off mid-send); a
--      fresh or logged one is left alone. Nothing is ever sent.
reset role;
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c013', 'Endframe', 'endframe');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c013', 'Laurie', '+14785552301');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c013'::uuid;
  v_conversation uuid;
  r record;
  v_never uuid;
  v_cut uuid;
  v_later timestamptz := now() + interval '1 hour';
  -- Confirming stamps sending_at with now(): a minute before it, the cut-off send is fresh.
  v_fresh timestamptz := now() - interval '1 minute';
  v_ids uuid[];
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr2stale1', '+14785552301', '2026-11-01 07:00Z', v_org, 'quote?', '2026-10-30 07:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2never', '2026-11-01 07:01Z', '#H9 Tomorrow', 'Tomorrow');
  v_never := r.out_outbound_id;
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2cut', '2026-11-01 07:02Z', '#H9 500 flat', '500 flat');
  v_cut := r.out_outbound_id;
  perform public.desk_confirm_client_text(v_cut, v_org);

  select array_agg(out_outbound_id) into v_ids from public.desk_list_stale_held_answers(v_fresh);
  assert v_never = any(v_ids) and not v_cut = any(v_ids), 'r2 backstop: only what is past the reservation is listed';
  select array_agg(out_outbound_id order by out_outbound_id) into v_ids
  from public.desk_list_stale_held_answers(v_later);
  assert v_never = any(v_ids) and v_cut = any(v_ids), 'r2 backstop: both listed once stale';

  select * into r from public.desk_settle_stale_held_answer(v_cut, v_fresh, null, v_later);
  assert r.out_status = 'skipped', 'r2 backstop: a fresh send is skipped, got ' || r.out_status;

  select * into r from public.desk_settle_stale_held_answer(v_never, v_later, null, v_later);
  assert r.out_status = 'not_sent' and r.out_held_conversation_id = v_conversation and r.out_state = 'held',
    'r2 backstop: never confirmed is not sent, got ' || r.out_status;
  assert (select outcome from public.outbound_client_texts where id = v_never) = 'revoked',
    'r2 backstop: revoked';
  assert (select outcome || '/' || reason || '/' || body from public.relay_replies
          where provider_message_id = 'SMkr2never') = 'rejected/held_not_sendable/#H9 Tomorrow',
    'r2 backstop: the reply is logged as not sendable';

  select * into r from public.desk_settle_stale_held_answer(v_cut, v_later, null, v_later);
  assert r.out_status = 'uncertain' and r.out_state = 'answered', 'r2 backstop: cut off is uncertain, got '
    || r.out_status;
  assert (select ha.body from public.held_answers ha join public.relay_replies rr on rr.id = ha.relay_reply_id
          where rr.provider_message_id = 'SMkr2cut') = '500 flat', 'r2 backstop: the answer is recorded';
  assert (select state from public.held_conversations where id = v_conversation) = 'answered',
    'r2 backstop: answered';

  select * into r from public.desk_settle_stale_held_answer(v_cut, v_later, null, v_later);
  assert r.out_status = 'skipped', 'r2 backstop: settled once';
  assert not exists (select 1 from public.desk_list_stale_held_answers(v_later) s
                     where s.out_outbound_id in (v_never, v_cut)), 'r2 backstop: nothing left to list';
end $$;
reset role;

-- 31e. The answer's re-check reads the conversation under the client's
--      intake lock and the conversation's row (desk_hold_client_text's
--      order): an approve still open makes it wait, then see 'approved'.
--      The other order: a re-check still open makes the approve wait. No
--      deadlock either way.
reset role;
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-00000000c014', 'Maleant', 'maleant');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-00000000c014', 'Jack', '+14785552401');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c014'::uuid;
  v_conversation uuid;
  r record;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr2lock1', '+14785552401', '2026-12-04 07:00Z', v_org, 'conjoined?', '2026-12-01 07:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2lock1', '2026-12-04 07:01Z', 'No', 'No');
  perform set_config('desk_test.lock_conversation', v_conversation::text, false);
  perform set_config('desk_test.lock_outbound', r.out_outbound_id::text, false);
end $$;
reset role;
begin;
set local role service_role;
select * from public.desk_approve_held_conversation(current_setting('desk_test.lock_conversation')::uuid,
  null, null, null, '00000000-0000-0000-0000-0000000000a1'::uuid, '{}'::jsonb, null, null,
  '2026-12-04 07:02Z') \g /dev/null
select dblink_connect('racer5', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer5', format($q$
  select out_status from public.desk_confirm_client_text(%L::uuid, '00000000-0000-0000-0000-00000000c014'::uuid)
$q$, current_setting('desk_test.lock_outbound'))) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer5') = 1, 'r2 confirm lock: the re-check waits for the approve';
end $$;
commit;
do $$
declare
  v_status text;
begin
  select out_status into v_status from dblink_get_result('racer5') as t(out_status text);
  assert v_status = 'revoked', 'r2 confirm lock: the re-check sees the approval, got ' || coalesce(v_status, 'null');
end $$;
select dblink_disconnect('racer5') \g /dev/null

-- The other order: a re-check still open, then an ignore waits for it.
reset role;
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c014'::uuid;
  v_conversation uuid;
  r record;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr2lock2', '+14785552401', '2026-12-04 08:00Z', v_org, 'and now?', '2026-12-04 07:59Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2lock2', '2026-12-04 08:01Z', 'Yes', 'Yes');
  perform set_config('desk_test.lock_conversation', v_conversation::text, false);
  perform set_config('desk_test.lock_outbound', r.out_outbound_id::text, false);
end $$;
reset role;
begin;
set local role service_role;
select * from public.desk_confirm_client_text(current_setting('desk_test.lock_outbound')::uuid,
  '00000000-0000-0000-0000-00000000c014'::uuid) \g /dev/null
select dblink_connect('racer6', current_setting('desk_test.dsn')) \g /dev/null
select dblink_send_query('racer6', format($q$
  select public.desk_ignore_held_conversation(%L::uuid, null, null, null,
    '00000000-0000-0000-0000-0000000000a1'::uuid, '2026-12-04 08:02Z')
$q$, current_setting('desk_test.lock_conversation'))) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('racer6') = 1, 'r2 confirm lock: the ignore waits for the re-check';
end $$;
commit;
do $$
declare
  v_result text;
begin
  select res into v_result from dblink_get_result('racer6') as t(res text);
  assert v_result = 'ignored', 'r2 confirm lock: the ignore lands after, got ' || coalesce(v_result, 'null');
end $$;
select dblink_disconnect('racer6') \g /dev/null

-- 31f. An approve that landed while the answer was in flight: the answer
--      is also Kyle's public message on the Ticket, never sent again.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c013'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_conversation uuid;
  v_ticket uuid;
  r record;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr2late1', '+14785552301', '2026-12-04 09:00Z', v_org, 'invoice?', '2026-12-01 09:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr2late', '2026-12-04 09:01Z', 'Sent it', 'Sent it');
  assert (select out_status from public.desk_confirm_client_text(r.out_outbound_id, v_org)) = 'confirmed',
    'r2 late approve: confirmed';
  select (out_ticket ->> 'id')::uuid into v_ticket from public.desk_approve_held_conversation(
    v_conversation, null, null, null, v_kyle, '{}'::jsonb, null, null, '2026-12-04 09:02Z');
  assert public.desk_answer_held_conversation(
    'SMkr2late', 'Sent it', '2026-12-04 09:01Z', v_conversation, 'Sent it', r.out_outbound_id,
    '2026-12-04 09:03Z', v_kyle) = 'approved', 'r2 late approve: recorded on the approved conversation';
  assert (select count(*) from public.ticket_messages
          where ticket_id = v_ticket and body = 'Sent it' and author_id = v_kyle and visibility = 'public'
            and not is_system) = 1, 'r2 late approve: posted as Kyle''s public message';
  assert (select ticket_id is not distinct from v_ticket and message_id is not null from public.relay_replies
          where provider_message_id = 'SMkr2late'), 'r2 late approve: the reply links the message';
end $$;
reset role;

-- 31g. The new functions are service-role only.
do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'public.desk_lock_relay_reply(text)',
    'public.desk_fence_relay_reply(text)',
    'public.desk_record_relay_reply(text, text, timestamptz, text, text, uuid, uuid, uuid, uuid, uuid)',
    'public.desk_release_held_answer(uuid)',
    'public.desk_list_stale_held_answers(timestamptz)',
    'public.desk_settle_stale_held_answer(uuid, timestamptz, uuid, timestamptz)'
  ] loop
    assert has_function_privilege('service_role', v_fn, 'execute'), v_fn || ': service_role runs it';
    assert not has_function_privilege('authenticated', v_fn, 'execute'), v_fn || ': authenticated cannot';
    assert not has_function_privilege('anon', v_fn, 'execute'), v_fn || ': anon cannot';
  end loop;
  assert not has_table_privilege('authenticated', 'public.outbound_client_texts', 'delete'),
    'authenticated cannot delete client texts';
end $$;

-- 32. Council round 3.
-- 32a. A released send is never deleted: it keeps its conversation and
--      the reply's MessageSid, so a retry resumes there (another
--      conversation is told which); the re-authorization re-checks the
--      state, number and opt-out, refreshing the row in place, or revokes
--      it. The service role can't delete client texts.
reset role;
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-00000000c020', 'Hooli', 'r3-hooli'),
  ('00000000-0000-0000-0000-00000000c021', 'Pied Piper', 'r3-pied-piper'),
  ('00000000-0000-0000-0000-00000000c022', 'Nucleus', 'r3-nucleus'),
  ('00000000-0000-0000-0000-00000000c023', 'Sliceline', 'r3-sliceline'),
  ('00000000-0000-0000-0000-00000000c024', 'Bream-Hall', 'r3-bream-hall');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values
  ('00000000-0000-0000-0000-00000000c020', 'Gavin', '+14785553001'),
  ('00000000-0000-0000-0000-00000000c021', 'Richard', '+14785553101'),
  ('00000000-0000-0000-0000-00000000c022', 'Denpok', '+14785553201'),
  ('00000000-0000-0000-0000-00000000c023', 'Dinesh', '+14785553301'),
  ('00000000-0000-0000-0000-00000000c024', 'Monica', '+14785553401');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000003f1'::uuid, '00000000-0000-0000-0000-00000000c021', null,
  'text', 'open', 'Compression', 'middle out');
insert into public.unmatched_texts (id, provider_message_id, from_number, body, received_at)
values ('00000000-0000-0000-0000-0000000003f2'::uuid, 'SMr3unmatched', '+14785553999', 'who?', '2026-12-04 08:00Z');
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c020'::uuid;
  v_conversation uuid;
  v_other uuid;
  v_id uuid;
  r record;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr3rel1', '+14785553001', '2026-12-04 10:00Z', v_org, 'pricing?', '2026-12-01 10:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3rel', '2026-12-04 10:01Z', 'Call me', 'Call me');
  v_id := r.out_outbound_id;
  assert public.desk_release_held_answer(v_id), 'r3 release: released';
  assert (select outcome = 'released' and held_conversation_id = v_conversation
            and relay_provider_message_id = 'SMkr3rel'
          from public.outbound_client_texts where id = v_id), 'r3 release: kept with its binding';

  -- A newer held conversation: the retry is told the send's own.
  select (out_conversation ->> 'id')::uuid into v_other from public.desk_hold_client_text(
    'SMr3rel2', '+14785553101', '2026-12-04 10:02Z', '00000000-0000-0000-0000-00000000c021'::uuid,
    'hey', '2026-12-01 10:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_other, '00000000-0000-0000-0000-00000000c021'::uuid, 'SMkr3rel', '2026-12-04 10:03Z', 'Call me', 'Call me');
  assert r.out_status = 'other_conversation' and r.out_held_conversation_id = v_conversation,
    'r3 release: another conversation names the send''s own, got ' || r.out_status;

  -- Its own conversation: authorized again, in place, freshly stamped.
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3rel', '2026-12-04 10:04Z', 'Call me', 'Call me');
  assert r.out_status = 'authorized' and r.out_outbound_id = v_id and r.out_to_number = '+14785553001',
    'r3 release: authorized again in place, got ' || r.out_status;
  assert (select outcome = 'authorized' and authorized_at = '2026-12-04 10:04Z'::timestamptz
          from public.outbound_client_texts where id = v_id), 'r3 release: a fresh authorized_at';
  assert (select count(*) from public.outbound_client_texts where relay_provider_message_id = 'SMkr3rel') = 1,
    'r3 release: one row';

  assert public.desk_release_held_answer(v_id), 'r3 release: released again';
  perform set_config('desk_test.r3_released', v_id::text, false);
  perform set_config('desk_test.r3_released_conversation', v_conversation::text, false);
  assert not has_table_privilege('service_role', 'public.outbound_client_texts', 'delete'),
    'r3 release: the service role cannot delete client texts';
end $$;
reset role;
update public.contact_phone_numbers set texting_enabled = false where phone_e164 = '+14785553001';
set role service_role;
do $$
declare
  v_id uuid := current_setting('desk_test.r3_released')::uuid;
  v_conversation uuid := current_setting('desk_test.r3_released_conversation')::uuid;
  r record;
begin
  -- Re-checked: texting is off now, so it is revoked, and the rejection is
  -- logged about its own conversation.
  select * into r from public.desk_authorize_held_answer(
    v_conversation, '00000000-0000-0000-0000-00000000c020'::uuid, 'SMkr3rel', '2026-12-04 10:05Z',
    'Call me', 'Call me');
  assert r.out_status = 'texting_off', 'r3 release: re-checked, got ' || r.out_status;
  assert (select outcome from public.outbound_client_texts where id = v_id) = 'revoked',
    'r3 release: revoked when it can''t be sent';
end $$;
reset role;
update public.contact_phone_numbers set texting_enabled = true where phone_e164 = '+14785553001';
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c020'::uuid;
  v_conversation uuid := current_setting('desk_test.r3_released_conversation')::uuid;
  v_later timestamptz := now() + interval '1 hour';
  r record;
begin
  -- A stale released send is settled like an authorized one.
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3stale', '2026-11-01 10:00Z', '#H1 Later', 'Later');
  perform public.desk_release_held_answer(r.out_outbound_id);
  assert exists (select 1 from public.desk_list_stale_held_answers(v_later) s
                 where s.out_outbound_id = r.out_outbound_id), 'r3 release: a stale released send is listed';
  assert (select out_status from public.desk_settle_stale_held_answer(r.out_outbound_id, v_later, null, v_later))
    = 'not_sent', 'r3 release: settled not sent';
  assert (select outcome from public.outbound_client_texts where id = r.out_outbound_id) = 'revoked',
    'r3 release: revoked by the backstop';
  assert (select outcome || '/' || reason from public.relay_replies where provider_message_id = 'SMkr3stale')
    = 'rejected/held_not_sendable', 'r3 release: logged as not sendable';
end $$;
reset role;

-- 32b. Any answer row fences its reply: split, approve, ignore and the
--      unmatched IGNORE are refused; a post only onto the Ticket its own
--      conversation was approved into, and a rejection only about its own
--      conversation, once the send was revoked or not sent.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c022'::uuid;
  v_ticket uuid := '00000000-0000-0000-0000-0000000003f1'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_conversation uuid;
  v_approved_ticket uuid;
  v_message uuid;
  r record;
begin
  select out_message_id into v_message from public.desk_append_client_text(
    'SMr3joined', '+14785553101', '2026-12-04 11:00Z', '00000000-0000-0000-0000-00000000c021'::uuid,
    v_ticket, 'also the logo');
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr3fence1', '+14785553201', '2026-12-04 11:01Z', v_org, 'namaste', '2026-12-01 11:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3fence', '2026-12-04 11:02Z', 'Hi', 'Hi');
  -- Dismissed before the re-check: revoked.
  perform public.desk_ignore_held_conversation(v_conversation, null, null, null, v_kyle, '2026-12-04 11:03Z');
  assert (select out_status from public.desk_confirm_client_text(r.out_outbound_id, v_org)) = 'revoked',
    'r3 fence: revoked at the re-check';

  assert public.desk_post_relay_reply(
    'SMkr3fence', 'Hi', '2026-12-04 11:04Z', v_ticket, v_kyle, 'Hi', '2026-12-04 11:04Z') is null,
    'r3 fence: never posted on another Ticket';
  assert (select count(*) from public.desk_split_text(
    'SMkr3fence', 'Hi', '2026-12-04 11:04Z', v_message, v_ticket, 'Logo', v_kyle, 'Hi',
    '2026-12-04 11:04Z')) = 0, 'r3 fence: a split is refused';
  assert (select out_status from public.desk_approve_held_conversation(
    v_conversation, 'SMkr3fence', 'Hi', '2026-12-04 11:04Z', null, '{}'::jsonb, null, null,
    '2026-12-04 11:04Z')) = 'duplicate', 'r3 fence: an approve is refused';
  assert public.desk_ignore_held_conversation(
    v_conversation, 'SMkr3fence', 'Hi', '2026-12-04 11:04Z', null, '2026-12-04 11:04Z') = 'duplicate',
    'r3 fence: an ignore is refused';
  assert public.desk_ignore_unmatched_text_by_relay(
    'SMkr3fence', 'Hi', '2026-12-04 11:04Z', '00000000-0000-0000-0000-0000000003f2'::uuid,
    '2026-12-04 11:04Z') = 'duplicate', 'r3 fence: an unmatched IGNORE is refused';
  assert not public.desk_record_relay_reply(
    'SMkr3fence', 'Hi', '2026-12-04 11:04Z', 'rejected', 'unconfirmed_alert', null, null, null, null),
    'r3 fence: a rejection about no conversation is refused';
  assert not exists (select 1 from public.relay_replies where provider_message_id = 'SMkr3fence'),
    'r3 fence: nothing logged';
  assert (select count(*) from public.ticket_messages where ticket_id = v_ticket and body = 'Hi') = 0,
    'r3 fence: nothing posted';
  assert (select outcome from public.unmatched_texts where id = '00000000-0000-0000-0000-0000000003f2') = 'pending',
    'r3 fence: the unmatched text is untouched';
  assert public.desk_record_relay_reply(
    'SMkr3fence', 'Hi', '2026-12-04 11:04Z', 'rejected', 'held_ignored', null, null, null, v_conversation),
    'r3 fence: the rejection about its own conversation is logged';

  -- Approved before the re-check: posted only on its own Ticket.
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr3fence2', '+14785553201', '2026-12-04 11:10Z', v_org, 'again', '2026-12-04 11:09Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3fence2', '2026-12-04 11:11Z', 'Sure', 'Sure');
  select (out_ticket ->> 'id')::uuid into v_approved_ticket from public.desk_approve_held_conversation(
    v_conversation, null, null, null, v_kyle, '{}'::jsonb, null, null, '2026-12-04 11:12Z');
  assert (select out_status from public.desk_confirm_client_text(r.out_outbound_id, v_org)) = 'revoked',
    'r3 fence: revoked by the approval';
  assert public.desk_post_relay_reply(
    'SMkr3fence2', 'Sure', '2026-12-04 11:13Z', v_ticket, v_kyle, 'Sure', '2026-12-04 11:13Z') is null,
    'r3 fence: not posted on another Ticket';
  assert public.desk_post_relay_reply(
    'SMkr3fence2', 'Sure', '2026-12-04 11:13Z', v_approved_ticket, v_kyle, 'Sure', '2026-12-04 11:13Z') is not null,
    'r3 fence: posted on the Ticket its conversation was approved into';
end $$;
reset role;

-- 32c. A refused answer send is settled not sent in the rejection's own
--      fenced transaction (p_outbound_id), before the fence check.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c023'::uuid;
  v_conversation uuid;
  r record;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr3refused1', '+14785553301', '2026-12-04 12:00Z', v_org, 'pizza?', '2026-12-01 12:00Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3refused', '2026-12-04 12:01Z', 'No', 'No');
  perform public.desk_confirm_client_text(r.out_outbound_id, v_org);
  assert not public.desk_record_relay_reply(
    'SMkr3refused', 'No', '2026-12-04 12:01Z', 'rejected', 'held_not_sendable', null, null, null, v_conversation),
    'r3 refused: a sending send fences the rejection';
  assert public.desk_record_relay_reply(
    'SMkr3refused', 'No', '2026-12-04 12:01Z', 'rejected', 'held_not_sendable', null, null, null, v_conversation,
    r.out_outbound_id), 'r3 refused: logged with the send settled';
  assert (select outcome = 'not_sent' and provider_message_id is null from public.outbound_client_texts
          where id = r.out_outbound_id), 'r3 refused: not sent';
  assert (select outcome || '/' || reason from public.relay_replies where provider_message_id = 'SMkr3refused')
    = 'rejected/held_not_sendable', 'r3 refused: the rejection is logged';
end $$;
reset role;

-- 32d. The backstop settles every unlogged answer: a sent one is recorded
--      as answered (no notice); a revoked or not-sent one is logged
--      rejected (the not-sent notice). Nothing is ever sent.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c023'::uuid;
  v_conversation uuid;
  v_later timestamptz := now() + interval '1 hour';
  r record;
  v_sent uuid;
  v_not_sent uuid;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr3backstop1', '+14785553301', '2026-12-04 13:00Z', v_org, 'open late?', '2026-12-04 12:59Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3sent', '2026-12-04 13:01Z', '#H1 Till 10', 'Till 10');
  v_sent := r.out_outbound_id;
  perform public.desk_confirm_client_text(v_sent, v_org);
  update public.outbound_client_texts set outcome = 'sent', provider_message_id = 'SMr3out1' where id = v_sent;
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3notsent', '2026-12-04 13:02Z', '#H1 Also', 'Also');
  v_not_sent := r.out_outbound_id;
  perform public.desk_confirm_client_text(v_not_sent, v_org);
  update public.outbound_client_texts set outcome = 'not_sent' where id = v_not_sent;

  assert (select count(*) from public.desk_list_stale_held_answers(v_later) s
          where s.out_outbound_id in (v_sent, v_not_sent)) = 2, 'r3 backstop: both listed';
  select * into r from public.desk_settle_stale_held_answer(v_sent, v_later, null, v_later);
  assert r.out_status = 'answered' and r.out_state = 'answered',
    'r3 backstop: a sent answer is recorded as answered, got ' || r.out_status;
  assert (select ha.body from public.held_answers ha join public.relay_replies rr on rr.id = ha.relay_reply_id
          where rr.provider_message_id = 'SMkr3sent') = 'Till 10', 'r3 backstop: the answer is recorded';
  select * into r from public.desk_settle_stale_held_answer(v_not_sent, v_later, null, v_later);
  assert r.out_status = 'not_sent', 'r3 backstop: a not-sent answer is not sent, got ' || r.out_status;
  assert (select outcome from public.outbound_client_texts where id = v_not_sent) = 'not_sent',
    'r3 backstop: its outcome kept';
  assert (select outcome || '/' || reason from public.relay_replies where provider_message_id = 'SMkr3notsent')
    = 'rejected/held_not_sendable', 'r3 backstop: logged as not sendable';
  assert not exists (select 1 from public.desk_list_stale_held_answers(v_later) s
                     where s.out_outbound_id in (v_sent, v_not_sent)), 'r3 backstop: settled once';
end $$;
reset role;

-- 32e. An answer landing on an approved conversation while the admin
--      author couldn't be read writes nothing and raises, so the retry
--      posts it on the Ticket.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c021'::uuid;
  v_kyle uuid := '00000000-0000-0000-0000-0000000000a1'::uuid;
  v_conversation uuid;
  v_ticket uuid;
  v_raised boolean := false;
  r record;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr3author1', '+14785553101', '2026-12-04 14:00Z', v_org, 'and the logo?', '2026-12-04 13:59Z');
  select * into r from public.desk_authorize_held_answer(
    v_conversation, v_org, 'SMkr3author', '2026-12-04 14:01Z', 'Done', 'Done');
  perform public.desk_confirm_client_text(r.out_outbound_id, v_org);
  select (out_ticket ->> 'id')::uuid into v_ticket from public.desk_approve_held_conversation(
    v_conversation, null, null, null, v_kyle, '{}'::jsonb, null, null, '2026-12-04 14:02Z');
  begin
    perform public.desk_answer_held_conversation(
      'SMkr3author', 'Done', '2026-12-04 14:01Z', v_conversation, 'Done', r.out_outbound_id,
      '2026-12-04 14:03Z', null, true);
  exception when others then
    v_raised := true;
  end;
  assert v_raised, 'r3 author: raised';
  assert not exists (select 1 from public.relay_replies where provider_message_id = 'SMkr3author'),
    'r3 author: nothing logged';
  assert public.desk_answer_held_conversation(
    'SMkr3author', 'Done', '2026-12-04 14:01Z', v_conversation, 'Done', r.out_outbound_id,
    '2026-12-04 14:04Z', v_kyle, false) = 'approved', 'r3 author: the retry records it';
  assert (select count(*) from public.ticket_messages where ticket_id = v_ticket and body = 'Done'
            and author_id = v_kyle) = 1, 'r3 author: posted on the Ticket';
end $$;
reset role;

-- 32f. An approval opens the Ticket with the first held text by insertion
--      order (held_texts.seq), never by the app's received_at clock.
set role service_role;
do $$
declare
  v_org uuid := '00000000-0000-0000-0000-00000000c024'::uuid;
  v_conversation uuid;
  v_ticket jsonb;
begin
  select (out_conversation ->> 'id')::uuid into v_conversation from public.desk_hold_client_text(
    'SMr3seq1', '+14785553401', '2026-12-04 15:00Z', v_org, 'first', '2026-12-04 14:59Z');
  -- Inserted second, but its clock reads earlier.
  perform public.desk_hold_client_text(
    'SMr3seq2', '+14785553401', '2026-12-04 14:00Z', v_org, 'second', '2026-12-04 13:59Z');
  assert (select count(*) from public.held_texts where held_conversation_id = v_conversation) = 2,
    'r3 seq: one conversation';
  select out_ticket into v_ticket from public.desk_approve_held_conversation(
    v_conversation, null, null, null, '00000000-0000-0000-0000-0000000000a1'::uuid, '{}'::jsonb, null, null,
    '2026-12-04 15:01Z');
  assert v_ticket ->> 'description' = 'first', 'r3 seq: the first inserted opens the Ticket, got '
    || coalesce(v_ticket ->> 'description', 'null');
  assert (select count(*) from public.ticket_messages
          where ticket_id = (v_ticket ->> 'id')::uuid and body = 'second') = 1, 'r3 seq: the second follows';
end $$;
reset role;

-- 32g. The recreated functions are service-role only.
do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'public.desk_record_relay_reply(text, text, timestamptz, text, text, uuid, uuid, uuid, uuid, uuid)',
    'public.desk_answer_held_conversation(text, text, timestamptz, uuid, text, uuid, timestamptz, uuid, boolean)',
    'public.desk_authorize_held_answer(uuid, uuid, text, timestamptz, text, text)',
    'public.desk_release_held_answer(uuid)',
    'public.desk_confirm_client_text(uuid, uuid)',
    'public.desk_fence_relay_reply(text)',
    'public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)',
    'public.desk_list_stale_held_answers(timestamptz)',
    'public.desk_settle_stale_held_answer(uuid, timestamptz, uuid, timestamptz)',
    'public.desk_approve_held_conversation(uuid, text, text, timestamptz, uuid, jsonb, uuid, text, timestamptz)'
  ] loop
    assert has_function_privilege('service_role', v_fn, 'execute'), v_fn || ': service_role runs it';
    assert not has_function_privilege('authenticated', v_fn, 'execute'), v_fn || ': authenticated cannot';
    assert not has_function_privilege('anon', v_fn, 'execute'), v_fn || ': anon cannot';
  end loop;
end $$;

\o
select 'ticket_desk database tests passed';
