-- Database tests for 20270102194020_inbound_email_alerts.sql. Run with
-- supabase/tests/run-ticket-desk-tests.sh. Never run this against a real
-- project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

begin;

insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000e1a01', 'Mailco', 'mailco-inbound-alerts');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values ('00000000-0000-0000-0000-0000000e1a02', '00000000-0000-0000-0000-0000000e1a01', null,
  'portal', 'open', 'Form broken', 'it fails');

-- Service role only.
do $$
declare
  r text;
begin
  assert (select relrowsecurity from pg_class where oid = 'public.inbound_email_alerts'::regclass),
    'RLS is on';
  assert not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'inbound_email_alerts'),
    'no policies';
  foreach r in array array['anon', 'authenticated'] loop
    assert not has_table_privilege(r, 'public.inbound_email_alerts', 'select, insert, update, delete'),
      r || ' has no access';
  end loop;
end $$;

set local role service_role;

-- One claim per email; a released claim can be taken again.
do $$
begin
  insert into public.inbound_email_alerts (email_id, ticket_id)
  values ('email-1', '00000000-0000-0000-0000-0000000e1a02');
  begin
    insert into public.inbound_email_alerts (email_id, ticket_id)
    values ('email-1', '00000000-0000-0000-0000-0000000e1a02');
    assert false, 'second claim: expected a unique violation';
  exception when unique_violation then
    null;
  end;
  delete from public.inbound_email_alerts where email_id = 'email-1';
  insert into public.inbound_email_alerts (email_id, ticket_id)
  values ('email-1', '00000000-0000-0000-0000-0000000e1a02');
  begin
    insert into public.inbound_email_alerts (email_id, ticket_id)
    values ('email-2', '00000000-0000-0000-0000-0000000e1aff');
    assert false, 'unknown Ticket: expected a foreign key violation';
  exception when foreign_key_violation then
    null;
  end;
end $$;

reset role;
delete from public.tickets where id = '00000000-0000-0000-0000-0000000e1a02';
do $$
begin
  assert not exists (select 1 from public.inbound_email_alerts), 'claims go with their Ticket';
end $$;

rollback;

\o
\echo 'inbound_email_alerts tests passed'
