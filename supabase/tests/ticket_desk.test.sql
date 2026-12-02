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

-- 2. Kyle's Relay reply posts once per MessageSid.
insert into public.relay_replies (provider_message_id, body) values ('SMkyle1', 'on it');
do $$
declare
  v_first uuid;
  v_second uuid;
begin
  v_first := public.desk_post_relay_reply(
    'SMkyle1', '00000000-0000-0000-0000-0000000000f1'::uuid,
    '00000000-0000-0000-0000-0000000000a1', 'on it', '2026-12-02 10:05Z');
  assert v_first is not null, 'relay post: expected a message';
  v_second := public.desk_post_relay_reply(
    'SMkyle1', '00000000-0000-0000-0000-0000000000f1'::uuid,
    '00000000-0000-0000-0000-0000000000a1', 'on it', '2026-12-02 10:06Z');
  assert v_second is null, 'relay post retry: expected nothing posted';
  assert (select count(*) from public.ticket_messages where body = 'on it') = 1,
    'relay post retry: expected one message';
  assert (select outcome from public.relay_replies where provider_message_id = 'SMkyle1') = 'relayed',
    'relay post: outcome relayed';
end $$;

-- 3. `#new` moves the joined text's message onto a new Ticket, once.
insert into public.relay_replies (provider_message_id, body) values ('SMkyle2', '#new');
insert into public.relay_replies (provider_message_id, body) values ('SMkyle3', '#new');
do $$
declare
  v_message uuid;
  r record;
  v_count int;
begin
  select message_id into v_message from public.inbound_texts where provider_message_id = 'SMjoin1';
  select * into r from public.desk_split_text(
    'SMkyle2', v_message, '00000000-0000-0000-0000-0000000000f1'::uuid,
    'the one on the home page', '2026-12-02 10:10Z');
  assert r.ticket_id is not null, 'split: expected a new Ticket';
  assert (select ticket_id from public.ticket_messages where id = v_message) = r.ticket_id,
    'split: the client message moves';
  assert (select ticket_id from public.inbound_texts where provider_message_id = 'SMjoin1') = r.ticket_id,
    'split: the inbound link moves';
  assert (select channel from public.tickets where id = r.ticket_id) = 'text', 'split: Text Ticket';
  assert (select outcome from public.relay_replies where provider_message_id = 'SMkyle2') = 'split',
    'split: outcome recorded with the split';
  assert exists (
    select 1 from public.ticket_messages
    where ticket_id = '00000000-0000-0000-0000-0000000000f1'::uuid
      and visibility = 'internal' and body = format('Split into #%s.', r.ticket_number)
  ), 'split: note on the original Ticket';

  -- The same reply again, or a second #new for the same text, splits nothing.
  select count(*) into v_count from public.desk_split_text(
    'SMkyle2', v_message, '00000000-0000-0000-0000-0000000000f1'::uuid, 'x', '2026-12-02 10:11Z');
  assert v_count = 0, 'split retry: expected nothing';
  select count(*) into v_count from public.desk_split_text(
    'SMkyle3', v_message, '00000000-0000-0000-0000-0000000000f1'::uuid, 'x', '2026-12-02 10:12Z');
  assert v_count = 0, 'second split of the same text: expected nothing';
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
    'public.desk_split_text(text, uuid, uuid, text, timestamptz)', 'execute'),
    'authenticated cannot split';
  assert not has_function_privilege('anon',
    'public.desk_assign_unmatched_texts(uuid, uuid, text, jsonb, timestamptz)', 'execute'),
    'anon cannot assign';
  assert has_function_privilege('service_role',
    'public.desk_post_relay_reply(text, uuid, uuid, text, timestamptz)', 'execute'),
    'service_role can post relay replies';
end $$;

\o
select 'ticket_desk database tests passed';
