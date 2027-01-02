-- Database tests for 20270102194040_text_intake_skips_logged.sql: a client
-- text never joins a Logged ticket on arrival, and the texting functions
-- work for a Portal or Email Ticket a client texted into. Run with
-- supabase/tests/run-ticket-desk-tests.sh. Never run this against a real
-- project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000e8a01', 'kyle-intake@example.test');
insert into public.profiles (id, email, role) values
  ('00000000-0000-0000-0000-0000000e8a01', 'kyle-intake@example.test', 'admin');
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000e8a02', 'Logco', 'logco-intake');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164) values
  ('00000000-0000-0000-0000-0000000e8a02', 'Jane', '+14785558001'),
  ('00000000-0000-0000-0000-0000000e8a02', 'Sam', '+14785558002');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description, last_activity_at) values
  ('00000000-0000-0000-0000-0000000e8a03', '00000000-0000-0000-0000-0000000e8a02', null,
    'logged', 'waiting_on_client', 'Logged one', 'logged', '2027-01-02 09:00Z');

do $$
declare
  f regprocedure := 'public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)';
begin
  assert not has_function_privilege('anon', f, 'execute'), 'not anon';
  assert not has_function_privilege('authenticated', f, 'execute'), 'not authenticated';
  assert has_function_privilege('service_role', f, 'execute'), 'service_role';
end $$;

set local role service_role;

do $$
declare
  kyle uuid := '00000000-0000-0000-0000-0000000e8a01';
  org uuid := '00000000-0000-0000-0000-0000000e8a02';
  logged uuid := '00000000-0000-0000-0000-0000000e8a03';
  portal uuid := '00000000-0000-0000-0000-0000000e8a04';
  emailed uuid := '00000000-0000-0000-0000-0000000e8a05';
  business text := '+14787775799';
  t uuid;
  reply uuid;
  fallback uuid;
  sent uuid;
  r record;
begin
  -- Only a Logged ticket is open: the text waits in the Inbox.
  select * into r from public.desk_receive_client_text(
    'SMm8in1', '+14785558001', business, '2027-01-02 10:00Z', org, 'any news?');
  assert r.out_status = 'pending', 'only a Logged ticket: expected pending, got ' || r.out_status;
  assert (select status from public.tickets where id = logged) = 'waiting_on_client', 'Logged ticket untouched';
  assert not exists (select 1 from public.ticket_messages where ticket_id = logged), 'no message on it';

  -- Kyle can still add it to the Logged ticket himself.
  select * into r from public.desk_attach_pending_texts(org, r.out_pending_group_id, logged, '2027-01-02 10:01Z');
  assert r.out_status = 'attached', 'manual attach to a Logged ticket, got ' || r.out_status;

  -- An older Portal Ticket is joined past the newer Logged one.
  insert into public.tickets (id, organization_id, created_by, channel, status, title, description, last_activity_at)
  values (portal, org, null, 'portal', 'waiting_on_client', 'Portal one', 'portal', '2027-01-01 09:00Z');
  select * into r from public.desk_receive_client_text(
    'SMm8in2', '+14785558001', business, '2027-01-02 10:02Z', org, 'about the form');
  assert r.out_status = 'joined' and (r.out_ticket->>'id')::uuid = portal, 'joins the Portal Ticket';
  assert (select status from public.tickets where id = portal) = 'open', 'Portal Ticket reopened';
  perform public.desk_receive_client_text(
    'SMm8in3', '+14785558002', business, '2027-01-02 10:03Z', org, 'me too');

  insert into public.tickets (id, organization_id, created_by, channel, status, title, description, last_activity_at)
  values (emailed, org, null, 'email', 'open', 'Email one', 'email', '2027-01-02 10:04Z');
  select * into r from public.desk_receive_client_text(
    'SMm8in4', '+14785558002', business, '2027-01-02 10:05Z', org, 'about the email');
  assert r.out_status = 'joined' and (r.out_ticket->>'id')::uuid = emailed, 'joins the Email Ticket';

  -- Authorize, confirm, record, retry and email fallback on either Channel.
  foreach t in array array[portal, emailed] loop
    insert into public.ticket_messages (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values (t, org, kyle, 'public', 'portal', 'On it', false, '2027-01-02 10:10Z')
    returning id into reply;
    insert into public.ticket_messages (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values (t, org, kyle, 'public', 'portal', 'Later', false, '2027-01-02 10:20Z')
    returning id into fallback;

    select * into r from public.desk_authorize_client_text(t, org, 'reply', '2027-01-02 10:10Z');
    assert r.out_status = 'authorized' and r.out_to_number = '+14785558002', 'authorized for the last texter';
    assert (select out_status from public.desk_confirm_client_text(r.out_outbound_id, org)) = 'confirmed', 'confirmed';
    perform public.desk_record_ticket_reply_text(
      r.out_outbound_id, 'SMm8out' || t, t, reply, org, 'On it', kyle, '2027-01-02 10:10Z', business);
    select id into sent from public.text_conversation_messages
    where ticket_message_id = reply and ticket_id = t and delivery_status = 'queued';
    assert sent is not null, 'reply text recorded';

    assert public.desk_record_text_delivery('SMm8out' || t, 'undelivered', '30003', '2027-01-02 10:11Z') = 'applied',
      'delivery status applied';
    select * into r from public.desk_start_text_retry(org, sent, kyle, '2027-01-02 10:12Z', business);
    assert r.out_status = 'claimed' and r.out_to_number = '+14785558002', 'retry claimed, got ' || r.out_status;
    assert (select ticket_id from public.text_conversation_messages where id = r.out_conversation_message_id) = t,
      'retry keeps the Ticket';
    assert (select out_status from public.desk_confirm_conversation_text(r.out_conversation_message_id, org)) = 'confirmed',
      'retry confirmed';
    perform public.desk_finish_conversation_reply(r.out_conversation_message_id, 'sent', 'SMm8retry' || t, '2027-01-02 10:12Z');

    perform public.desk_record_ticket_reply_email_fallback(t, fallback, org, 'Later', kyle, '2027-01-02 10:20Z');
    assert (select delivery_status from public.text_conversation_messages where ticket_message_id = fallback)
      = 'email_fallback', 'email fallback recorded';
  end loop;
end $$;

reset role;
rollback;

\o
\echo 'text_intake_skips_logged tests passed'
