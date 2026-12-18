-- Database tests for Bank documents and Upload links
-- (20261218120000_bank_documents.sql). Run with
-- supabase/tests/run-ticket-desk-tests.sh after ticket_desk.test.sql, on the
-- same throwaway database. Any failed assert aborts with a non-zero exit.
-- Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

-- Fixtures: two clients of their own (Kyle's admin profile ...a1 exists).
insert into public.organizations (id, name, slug, primary_contact_name)
values
  ('00000000-0000-0000-0000-0000000bd001', 'Bankco', 'bankco', 'Jane Doe'),
  ('00000000-0000-0000-0000-0000000bd002', 'Otherco', 'otherco', null);

-- 1. The bucket is private, 10 MB, PDF/JPG/PNG only, and no storage policy
--    lets a signed-in user or visitor at it.
do $$
begin
  assert (select public from storage.buckets where id = 'bank-documents') = false, 'bucket: private';
  assert (select file_size_limit from storage.buckets where id = 'bank-documents') = 10485760,
    'bucket: 10 MB';
  assert (select allowed_mime_types from storage.buckets where id = 'bank-documents')
    = array['application/pdf', 'image/jpeg', 'image/png'], 'bucket: PDF, JPG, PNG';
  assert not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and (coalesce(qual, '') || coalesce(with_check, '')) like '%bank-documents%'
  ), 'bucket: no storage policy names it';
end $$;

-- 2. Grants: admins (through RLS) read documents and link state, never a
--    link's secret hash; nobody but the service role writes or calls the
--    functions.
do $$
begin
  assert has_table_privilege('authenticated', 'public.bank_documents', 'select'),
    'authenticated selects bank_documents (RLS picks the rows)';
  assert not has_table_privilege('authenticated', 'public.bank_documents', 'insert'),
    'authenticated cannot insert bank_documents';
  assert not has_table_privilege('authenticated', 'public.bank_documents', 'update'),
    'authenticated cannot update bank_documents';
  assert not has_table_privilege('authenticated', 'public.bank_documents', 'delete'),
    'authenticated cannot delete bank_documents';
  assert not has_table_privilege('anon', 'public.bank_documents', 'select'),
    'anon cannot select bank_documents';
  assert has_column_privilege('authenticated', 'public.bank_upload_links', 'expires_at', 'select'),
    'authenticated selects link state';
  assert not has_column_privilege('authenticated', 'public.bank_upload_links', 'token_hash', 'select'),
    'authenticated never selects a link''s hash';
  assert not has_table_privilege('authenticated', 'public.bank_upload_links', 'update'),
    'authenticated cannot update links';
  assert not has_table_privilege('anon', 'public.bank_upload_links', 'select'),
    'anon cannot select links';
  assert not has_function_privilege('authenticated',
    'public.bank_create_upload_link(uuid, text, uuid, timestamptz, timestamptz)', 'execute'),
    'authenticated cannot create links';
  assert not has_function_privilege('anon',
    'public.bank_complete_upload(uuid, text, text, text, bigint, timestamptz)', 'execute'),
    'anon cannot complete uploads';
  assert has_function_privilege('service_role',
    'public.bank_create_upload_link(uuid, text, uuid, timestamptz, timestamptz)', 'execute'),
    'service role creates links';
  assert has_function_privilege('service_role',
    'public.bank_cancel_upload_link(uuid, timestamptz)', 'execute'),
    'service role cancels links';
  assert has_function_privilege('service_role',
    'public.bank_start_upload(uuid, timestamptz, text)', 'execute'),
    'service role starts uploads';
  assert has_function_privilege('service_role',
    'public.bank_complete_upload(uuid, text, text, text, bigint, timestamptz)', 'execute'),
    'service role completes uploads';
  assert has_function_privilege('service_role',
    'public.bank_claim_upload_sweep(uuid, timestamptz, timestamptz)', 'execute'),
    'service role claims sweeps';
  assert not has_function_privilege('authenticated',
    'public.bank_claim_upload_sweep(uuid, timestamptz, timestamptz)', 'execute'),
    'authenticated cannot claim sweeps';
end $$;

set role service_role;

-- 3. One open link per client: a new link cancels the unused one; an
--    unknown client gets no link.
do $$
declare
  r record;
  v_first uuid;
begin
  select * into r from public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd001', repeat('a', 64), '00000000-0000-0000-0000-0000000000a1',
    '2026-12-18 10:00Z', '2026-12-25 10:00Z');
  v_first := r.out_link_id;
  assert v_first is not null, 'create: a link';
  assert r.out_replaced_link_ids = '{}', 'create: nothing replaced';

  select * into r from public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd001', repeat('b', 64), '00000000-0000-0000-0000-0000000000a1',
    '2026-12-18 11:00Z', '2026-12-25 11:00Z');
  assert r.out_replaced_link_ids = array[v_first], 'create again: the first link is replaced';
  assert (select cancelled_at from public.bank_upload_links where id = v_first) = '2026-12-18 11:00Z',
    'create again: the first link is cancelled';
  assert (select count(*) from public.bank_upload_links
          where organization_id = '00000000-0000-0000-0000-0000000bd001'
            and used_at is null and cancelled_at is null) = 1, 'create again: one open link';

  select * into r from public.bank_create_upload_link(
    gen_random_uuid(), repeat('c', 64), null, '2026-12-18 10:00Z', '2026-12-25 10:00Z');
  assert not found, 'create: unknown client gets no link';
end $$;

-- The database refuses a second open link even without the function.
do $$
begin
  begin
    insert into public.bank_upload_links (organization_id, token_hash, expires_at)
    values ('00000000-0000-0000-0000-0000000bd001', repeat('d', 64), '2026-12-25 10:00Z');
    assert false, 'second open link: expected a unique violation';
  exception when unique_violation then
    null;
  end;
end $$;

-- 4. An upload finishes once: a started link records one Bank document and
--    closes; a retry returns the same document; a cancelled, unstarted or
--    long-expired link records nothing.
do $$
declare
  v_link uuid;
  r record;
  v_doc uuid;
begin
  select id into v_link from public.bank_upload_links where token_hash = repeat('b', 64);

  select * into r from public.bank_complete_upload(
    v_link, 'staging/test', '00000000-0000-0000-0000-0000000bd001/x', 'pdf', 1000, '2026-12-18 11:05Z');
  assert not found, 'complete before start: nothing';

  assert public.bank_start_upload(v_link, '2026-12-18 11:04Z', 'staging/test'), 'start: open link starts';
  assert (select upload_path from public.bank_upload_links where id = v_link) = 'staging/test',
    'start: records the attempt''s path';

  select * into r from public.bank_complete_upload(
    v_link, 'staging/test', '00000000-0000-0000-0000-0000000bd001/x', 'pdf', 1000, '2026-12-18 11:05Z');
  assert r.out_created, 'complete: created';
  v_doc := r.out_document_id;
  assert (select used_at from public.bank_upload_links where id = v_link) = '2026-12-18 11:05Z',
    'complete: link used';
  assert (select bank_document_id from public.bank_upload_links where id = v_link) = v_doc,
    'complete: link points at its document';
  assert (select organization_id from public.bank_documents where id = v_doc)
    = '00000000-0000-0000-0000-0000000bd001', 'complete: document belongs to the client';

  select * into r from public.bank_complete_upload(
    v_link, 'staging/test', '00000000-0000-0000-0000-0000000bd001/x', 'pdf', 1000, '2026-12-18 11:06Z');
  assert r.out_document_id = v_doc and not r.out_created, 'complete retry: same document, not new';
  assert (select count(*) from public.bank_documents where id = v_doc) = 1, 'complete retry: one row';

  assert not public.bank_start_upload(v_link, '2026-12-18 11:07Z', 'staging/test'), 'start: a used link does not start';

  -- Making a new link leaves a used one alone.
  perform public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd001', repeat('e', 64), null, '2026-12-18 12:00Z', '2026-12-25 12:00Z');
  assert (select cancelled_at from public.bank_upload_links where id = v_link) is null,
    'a used link is never cancelled';
end $$;

do $$
declare
  v_link uuid;
  v_cancelled uuid[];
  r record;
begin
  select id into v_link from public.bank_upload_links where token_hash = repeat('e', 64);
  assert public.bank_start_upload(v_link, '2026-12-18 12:01Z', 'staging/test'), 'start: second link';
  v_cancelled := public.bank_cancel_upload_link('00000000-0000-0000-0000-0000000bd001', '2026-12-18 12:02Z');
  assert v_cancelled = array[v_link], 'cancel: returns the cancelled link';
  assert not public.bank_start_upload(v_link, '2026-12-18 12:03Z', 'staging/test'), 'start: cancelled link does not start';
  select * into r from public.bank_complete_upload(
    v_link, 'staging/test', '00000000-0000-0000-0000-0000000bd001/y', 'png', 1000, '2026-12-18 12:03Z');
  assert not found, 'complete: cancelled link records nothing';
  assert public.bank_cancel_upload_link('00000000-0000-0000-0000-0000000bd001', '2026-12-18 12:04Z') = '{}',
    'cancel: nothing left to cancel';
end $$;

-- Expiry: an unstarted expired link can't start; one started before it
-- expired can finish within the upload's two hours, not after.
do $$
declare
  v_link uuid;
  r record;
begin
  select out_link_id into v_link from public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd002', repeat('f', 64), null, '2026-12-01 10:00Z', '2026-12-08 10:00Z');
  assert not public.bank_start_upload(v_link, '2026-12-08 10:00Z', 'staging/test'), 'start: expired link does not start';
  assert public.bank_start_upload(v_link, '2026-12-08 09:30Z', 'staging/test'), 'start: just before expiry';
  select * into r from public.bank_complete_upload(
    v_link, 'staging/test', '00000000-0000-0000-0000-0000000bd002/z', 'jpg', 1000, '2026-12-08 11:31Z');
  assert not found, 'complete: past the upload''s two hours records nothing';
  select * into r from public.bank_complete_upload(
    v_link, 'staging/test', '00000000-0000-0000-0000-0000000bd002/z', 'jpg', 1000, '2026-12-08 11:00Z');
  assert r.out_created, 'complete: inside the upload''s two hours after expiry';
end $$;

-- Bad values never land in a row.
do $$
declare
  v_link uuid;
begin
  select out_link_id into v_link from public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd002', repeat('9', 64), null, '2026-12-18 10:00Z', '2026-12-25 10:00Z');
  perform public.bank_start_upload(v_link, '2026-12-18 10:01Z', 'staging/test');
  begin
    perform public.bank_complete_upload(
    v_link, 'staging/test', 'p', 'gif', 1000, '2026-12-18 10:02Z');
    assert false, 'gif: expected a check violation';
  exception when check_violation then null;
  end;
  begin
    perform public.bank_complete_upload(
    v_link, 'staging/test', 'p', 'pdf', 10485761, '2026-12-18 10:02Z');
    assert false, 'oversize: expected a check violation';
  exception when check_violation then null;
  end;
  begin
    insert into public.bank_upload_links (organization_id, token_hash, expires_at)
    values ('00000000-0000-0000-0000-0000000bd001', 'not-a-hash', '2026-12-25 10:00Z');
    assert false, 'hash: expected a check violation';
  exception when check_violation then null;
  end;
end $$;

-- 4b. Only the latest attempt can be recorded, and a swept link records
--     nothing; the sweep claim re-checks under the lock and keeps a used
--     link's document path.
do $$
declare
  v_link uuid;
  r record;
begin
  select out_link_id into v_link from public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd002', repeat('5', 64), null, '2026-12-18 14:00Z', '2026-12-25 14:00Z');
  perform public.bank_start_upload(v_link, '2026-12-18 14:01Z', 'staging/first');
  perform public.bank_start_upload(v_link, '2026-12-18 14:02Z', 'staging/second');
  select * into r from public.bank_complete_upload(
    v_link, 'staging/first', 'org/first', 'pdf', 100, '2026-12-18 14:03Z');
  assert not found, 'complete: an older attempt is refused';

  -- Not claimable while it can still finish.
  select * into r from public.bank_claim_upload_sweep(v_link, '2026-12-18 16:03Z', '2026-12-18 16:03Z');
  assert not found, 'claim: an open link with a live slot is not swept';

  perform public.bank_cancel_upload_link('00000000-0000-0000-0000-0000000bd002', '2026-12-18 14:04Z');
  select * into r from public.bank_claim_upload_sweep(v_link, '2026-12-18 16:03Z', '2026-12-18 16:03Z');
  assert found and not r.out_used and r.out_document_path is null, 'claim: cancelled link claimed';
  assert (select swept_at from public.bank_upload_links where id = v_link) = '2026-12-18 16:03Z', 'claim: marked';
  select * into r from public.bank_claim_upload_sweep(v_link, '2026-12-18 16:04Z', '2026-12-18 16:04Z');
  assert not found, 'claim: once';
end $$;

do $$
declare
  v_link uuid;
  r record;
begin
  select out_link_id into v_link from public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd002', repeat('6', 64), null, '2026-12-18 15:00Z', '2026-12-18 15:30Z');
  perform public.bank_start_upload(v_link, '2026-12-18 15:20Z', 'staging/late');
  -- The sweep claims it once its slot ran out...
  select * into r from public.bank_claim_upload_sweep(v_link, '2026-12-18 17:21Z', '2026-12-18 17:21Z');
  assert found, 'claim: expired link claimed';
  -- ...so a finish that arrives late (its clock behind) records nothing.
  select * into r from public.bank_complete_upload(
    v_link, 'staging/late', 'org/late', 'pdf', 100, '2026-12-18 15:25Z');
  assert not found, 'complete: a swept link records nothing';
end $$;

do $$
declare
  r record;
begin
  select * into r from public.bank_claim_upload_sweep(
    (select id from public.bank_upload_links where token_hash = repeat('b', 64)),
    '2026-12-19 00:00Z', '2026-12-19 00:00Z');
  assert found and r.out_used, 'claim: used link claimed';
  assert r.out_document_path = '00000000-0000-0000-0000-0000000bd001/x', 'claim: returns the kept path';
end $$;

-- 5. A Relay alert can be about a Bank document.
do $$
begin
  insert into public.relay_alerts (bank_document_id, body, sent_at, pending)
  select id, '[Bankco] Bank document received', '2026-12-18 11:05Z', false
  from public.bank_documents where storage_path = '00000000-0000-0000-0000-0000000bd001/x';
  begin
    insert into public.relay_alerts (body, sent_at, pending)
    values ('about nothing', '2026-12-18 11:05Z', false);
    assert false, 'alert with no subject: expected a check violation';
  exception when check_violation then null;
  end;
end $$;

-- 6. A client with a Bank document, or with any Upload link (the sweep
--    needs it), can't be deleted out from under it.
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000bd003', 'Linkonly', 'linkonly');
do $$
begin
  perform public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd003', repeat('4', 64), null, '2026-12-18 10:00Z', '2026-12-25 10:00Z');
  begin
    delete from public.organizations where id = '00000000-0000-0000-0000-0000000bd003';
    assert false, 'delete client with a link: expected a foreign key violation';
  exception when foreign_key_violation then null;
  end;
  begin
    delete from public.organizations where id = '00000000-0000-0000-0000-0000000bd001';
    assert false, 'delete client: expected a foreign key violation';
  exception when foreign_key_violation then null;
  end;
end $$;
reset role;

-- 7. RLS: a signed-in client sees no Bank documents or links, even their
--    own organization's; the admin sees them.
insert into auth.users (id, email)
values ('00000000-0000-0000-0000-0000000bdb01', 'jane@bankco.test');
insert into public.profiles (id, email, role)
values ('00000000-0000-0000-0000-0000000bdb01', 'jane@bankco.test', 'client');
insert into public.organization_members (organization_id, user_id)
values ('00000000-0000-0000-0000-0000000bd001', '00000000-0000-0000-0000-0000000bdb01');
begin;
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-0000-0000-0000000bdb01", "role": "authenticated"}', true) \g /dev/null
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000bdb01', true) \g /dev/null
do $$
begin
  assert (select count(*) from public.bank_documents) = 0, 'client: no Bank documents';
  assert (select count(*) from (select id from public.bank_upload_links) l) = 0, 'client: no links';
end $$;
commit;
begin;
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-0000-0000-0000000000a1", "role": "authenticated"}', true) \g /dev/null
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true) \g /dev/null
do $$
begin
  assert (select count(*) from public.bank_documents
          where organization_id = '00000000-0000-0000-0000-0000000bd001') = 1, 'admin: reads documents';
  assert (select count(*) from (select id, expires_at from public.bank_upload_links
          where organization_id = '00000000-0000-0000-0000-0000000bd001') l) = 3, 'admin: reads link state';
end $$;
commit;

-- 8. Two finishes racing on one link record one Bank document: the second
--    waits on the link's lock, then returns the first's document.
set role service_role;
select set_config('bank_test.link', (
  select out_link_id::text from public.bank_create_upload_link(
    '00000000-0000-0000-0000-0000000bd002', repeat('7', 64), null, '2026-12-18 13:00Z', '2026-12-25 13:00Z')
), false) \g /dev/null
select public.bank_start_upload(current_setting('bank_test.link')::uuid, '2026-12-18 13:01Z', 'staging/test') \g /dev/null
reset role;
create extension if not exists dblink;
select dblink_connect('bank_racer', :'race_dsn') \g /dev/null
begin;
set local role service_role;
select * from public.bank_complete_upload(
    current_setting('bank_test.link')::uuid, 'staging/test', '00000000-0000-0000-0000-0000000bd002/r', 'pdf', 1000,
  '2026-12-18 13:02Z') \g /dev/null
select dblink_send_query('bank_racer', format($q$
  select out_document_id, out_created from public.bank_complete_upload(
    %L::uuid, 'staging/test', '00000000-0000-0000-0000-0000000bd002/r', 'pdf', 1000, '2026-12-18 13:02Z')
$q$, current_setting('bank_test.link'))) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('bank_racer') = 1, 'race: the second finish waits for the first';
end $$;
commit;
do $$
declare
  v_doc uuid;
  v_created boolean;
begin
  select out_document_id, out_created into v_doc, v_created
  from dblink_get_result('bank_racer') as t(out_document_id uuid, out_created boolean);
  assert not v_created, 'race: the second finish creates nothing';
  assert v_doc = (select bank_document_id from public.bank_upload_links
                  where id = current_setting('bank_test.link')::uuid), 'race: same document';
  assert (select count(*) from public.bank_documents
          where storage_path = '00000000-0000-0000-0000-0000000bd002/r') = 1, 'race: one document';
end $$;
select dblink_disconnect('bank_racer') \g /dev/null

\o
\echo 'bank_documents tests passed'
