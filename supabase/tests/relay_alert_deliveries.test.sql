-- Database tests for relay_alert_deliveries. Run with
-- supabase/tests/run-ticket-desk-tests.sh. Never run against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null

insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000a5c01', 'Relay Co', 'relay-co');
insert into public.contact_phone_numbers (organization_id, contact_name, phone_e164)
values ('00000000-0000-0000-0000-0000000a5c01', 'Jane', '+14785550555');
insert into public.unmatched_texts (id, provider_message_id, from_number, body, received_at)
values ('00000000-0000-0000-0000-0000000a5e01', 'SMh5u', '+14785550556', 'hello', '2027-01-02 10:00Z');
with auth as (
  insert into public.ach_authorizations (organization_id)
  values ('00000000-0000-0000-0000-0000000a5c01') returning id
)
insert into public.bank_documents (id, organization_id, authorization_id, kind, storage_path, file_type, file_size)
select '00000000-0000-0000-0000-0000000a5d01', '00000000-0000-0000-0000-0000000a5c01', id,
  'bank_document', 'h5/doc', 'pdf', 100 from auth;

do $$
declare
  v_role text;
begin
  assert (select relrowsecurity from pg_class where oid = 'public.relay_alert_deliveries'::regclass), 'RLS on';
  foreach v_role in array array['anon', 'authenticated'] loop
    assert not has_table_privilege(v_role, 'public.relay_alert_deliveries', 'select, insert, update, delete'),
      v_role || ' has no access';
    assert not has_function_privilege(v_role,
      'public.desk_start_relay_delivery(uuid, uuid, uuid, uuid, uuid, text, timestamptz)', 'execute'),
      v_role || ' cannot start';
    assert not has_function_privilege(v_role, 'public.desk_claim_relay_delivery(uuid, timestamptz)', 'execute'),
      v_role || ' cannot claim';
  end loop;
end $$;

set role service_role;

do $$
declare
  v_org uuid := '00000000-0000-0000-0000-0000000a5c01';
  v_unmatched uuid := '00000000-0000-0000-0000-0000000a5e01';
  v_doc uuid := '00000000-0000-0000-0000-0000000a5d01';
  v_ticket uuid := '00000000-0000-0000-0000-0000000a5f01';
  v_at timestamptz := '2027-01-02 10:00Z';
  r record;
  v_first jsonb;
  v_again jsonb;
  v_id uuid;
begin
  -- Every kind of subject starts once.
  select * into r from public.desk_receive_client_text(
    'SMh5a', '+14785550555', '+14787775799', v_at, v_org, 'pending one');
  assert r.out_status = 'pending', 'fixture: pending';
  v_first := public.desk_start_relay_delivery(null, null, r.out_conversation_message_id, null, null, 'b', v_at);
  assert (v_first->>'claimed')::boolean and v_first->>'state' = 'sending' and (v_first->>'attempts')::int = 1,
    'start: claimed as sending';
  v_again := public.desk_start_relay_delivery(null, null, r.out_conversation_message_id, null, null, 'other', v_at);
  assert not (v_again->>'claimed')::boolean and v_again->>'id' = v_first->>'id' and v_again->>'body' = 'b',
    'repeat: the first row, unclaimed';

  insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
  values (v_ticket, v_org, null, 'portal', 'open', 'T', 'D');
  select * into r from public.desk_receive_client_text(
    'SMh5b', '+14785550555', '+14787775799', v_at, v_org, 'joined one');
  assert r.out_status = 'joined', 'fixture: joined';
  assert (public.desk_start_relay_delivery(v_ticket, r.out_message_id, null, null, null, 'b', v_at)->>'claimed')::boolean;
  assert not (public.desk_start_relay_delivery(v_ticket, r.out_message_id, null, null, null, 'b', v_at)->>'claimed')::boolean;
  assert (public.desk_start_relay_delivery(null, null, null, v_unmatched, null, 'b', v_at)->>'claimed')::boolean;
  assert not (public.desk_start_relay_delivery(null, null, null, v_unmatched, null, 'b', v_at)->>'claimed')::boolean;
  v_first := public.desk_start_relay_delivery(null, null, null, null, v_doc, 'b', v_at);
  assert (v_first->>'claimed')::boolean;
  assert not (public.desk_start_relay_delivery(null, null, null, null, v_doc, 'b', v_at)->>'claimed')::boolean;
  v_id := (v_first->>'id')::uuid;

  -- Only an owed delivery can be claimed, once.
  assert public.desk_claim_relay_delivery(v_id, v_at) is null, 'sending is never claimed';
  update public.relay_alert_deliveries set state = 'owed' where id = v_id;
  v_again := public.desk_claim_relay_delivery(v_id, v_at);
  assert v_again->>'state' = 'sending' and (v_again->>'attempts')::int = 2, 'claim: next attempt';
  assert public.desk_claim_relay_delivery(v_id, v_at) is null, 'claim: only once';
  update public.relay_alert_deliveries set state = 'uncertain' where id = v_id;
  assert public.desk_claim_relay_delivery(v_id, v_at) is null, 'uncertain is never claimed';
  update public.relay_alert_deliveries set state = 'abandoned' where id = v_id;
  assert public.desk_claim_relay_delivery(v_id, v_at) is null, 'abandoned is never claimed';

  begin
    update public.relay_alert_deliveries set state = 'delivered' where id = v_id;
    assert false, 'delivered needs a channel';
  exception when check_violation then null;
  end;
  update public.relay_alert_deliveries set state = 'delivered', delivered_via = 'email' where id = v_id;
  assert public.desk_claim_relay_delivery(v_id, v_at) is null, 'delivered is never claimed';

  begin
    perform public.desk_start_relay_delivery(v_ticket, null, null, null, null, 'b', v_at);
    assert false, 'a new Ticket''s alert has no delivery row';
  exception when check_violation then null;
  end;
end $$;

reset role;
delete from public.tickets where id = '00000000-0000-0000-0000-0000000a5f01';
do $$
begin
  assert not exists (select 1 from public.relay_alert_deliveries where message_id is not null),
    'deleting a Ticket removes its deliveries';
end $$;

\o
select 'relay_alert_deliveries database tests passed';
