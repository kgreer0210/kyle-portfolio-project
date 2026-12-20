-- Database tests for Bank documents and Upload links
-- (20261218120000_bank_documents.sql) and ACH authorizations
-- (20261220200000_ach_authorizations.sql). Run with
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

-- Helpers: a link on a new ACH authorization for the client, and cancelling
-- the client's open one.
create function public.bank_test_authorization(p_organization_id uuid) returns uuid
language sql as $$
  insert into public.ach_authorizations (organization_id) values (p_organization_id) returning id
$$;
create function public.bank_test_link(p_organization_id uuid, p_token_hash text, p_created_by uuid,
  p_now timestamptz, p_expires_at timestamptz)
returns table (out_link_id uuid, out_replaced_link_ids uuid[])
language plpgsql as $$
declare
  r record;
begin
  select * into r from public.bank_create_upload_link(
    public.bank_test_authorization(p_organization_id), p_token_hash, p_created_by, p_now, p_expires_at);
  assert r.out_status = 'created', 'link helper: created';
  return query select l.id, r.out_replaced_link_ids from public.bank_upload_links l
    where l.token_hash = p_token_hash;
end $$;
create function public.bank_test_cancel(p_organization_id uuid, p_now timestamptz) returns uuid[]
language sql as $$
  select public.bank_cancel_upload_link((
    select authorization_id from public.bank_upload_links
    where organization_id = p_organization_id and used_at is null and cancelled_at is null), p_now)
$$;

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
  select * into r from public.bank_test_link(
    '00000000-0000-0000-0000-0000000bd001', repeat('a', 64), '00000000-0000-0000-0000-0000000000a1',
    '2026-12-18 10:00Z', '2026-12-25 10:00Z');
  v_first := r.out_link_id;
  assert v_first is not null, 'create: a link';
  assert r.out_replaced_link_ids = '{}', 'create: nothing replaced';

  select * into r from public.bank_test_link(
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
  assert r.out_status = 'not_found', 'create: unknown ACH authorization gets no link';
  assert not exists (select 1 from public.bank_upload_links where token_hash = repeat('c', 64)),
    'create: no row for it';
end $$;

-- The database refuses a second open link even without the function.
do $$
begin
  begin
    insert into public.bank_upload_links (organization_id, authorization_id, token_hash, expires_at)
    values ('00000000-0000-0000-0000-0000000bd001',
      public.bank_test_authorization('00000000-0000-0000-0000-0000000bd001'),
      repeat('d', 64), '2026-12-25 10:00Z');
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
  perform public.bank_test_link(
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
  v_cancelled := public.bank_test_cancel('00000000-0000-0000-0000-0000000bd001', '2026-12-18 12:02Z');
  assert v_cancelled = array[v_link], 'cancel: returns the cancelled link';
  assert not public.bank_start_upload(v_link, '2026-12-18 12:03Z', 'staging/test'), 'start: cancelled link does not start';
  select * into r from public.bank_complete_upload(
    v_link, 'staging/test', '00000000-0000-0000-0000-0000000bd001/y', 'png', 1000, '2026-12-18 12:03Z');
  assert not found, 'complete: cancelled link records nothing';
  assert public.bank_test_cancel('00000000-0000-0000-0000-0000000bd001', '2026-12-18 12:04Z') = '{}',
    'cancel: nothing left to cancel';
end $$;

-- Expiry: an unstarted expired link can't start; one started before it
-- expired can finish within the upload's two hours, not after.
do $$
declare
  v_link uuid;
  r record;
begin
  select out_link_id into v_link from public.bank_test_link(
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
  select out_link_id into v_link from public.bank_test_link(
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
    insert into public.bank_upload_links (organization_id, authorization_id, token_hash, expires_at)
    values ('00000000-0000-0000-0000-0000000bd001',
      public.bank_test_authorization('00000000-0000-0000-0000-0000000bd001'),
      'not-a-hash', '2026-12-25 10:00Z');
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
  select out_link_id into v_link from public.bank_test_link(
    '00000000-0000-0000-0000-0000000bd002', repeat('5', 64), null, '2026-12-18 14:00Z', '2026-12-25 14:00Z');
  perform public.bank_start_upload(v_link, '2026-12-18 14:01Z', 'staging/first');
  perform public.bank_start_upload(v_link, '2026-12-18 14:02Z', 'staging/second');
  select * into r from public.bank_complete_upload(
    v_link, 'staging/first', 'org/first', 'pdf', 100, '2026-12-18 14:03Z');
  assert not found, 'complete: an older attempt is refused';

  -- Not claimable while it can still finish.
  select * into r from public.bank_claim_upload_sweep(v_link, '2026-12-18 16:03Z', '2026-12-18 16:03Z');
  assert not found, 'claim: an open link with a live slot is not swept';

  perform public.bank_test_cancel('00000000-0000-0000-0000-0000000bd002', '2026-12-18 14:04Z');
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
  select out_link_id into v_link from public.bank_test_link(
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
  perform public.bank_test_link(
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
  select out_link_id::text from public.bank_test_link(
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

-- 9. ACH authorizations. Nobody but the server writes them or sees Kyle's
--    unfinished uploads.
do $$
declare
  f text;
begin
  assert not has_table_privilege('authenticated', 'public.ach_authorizations', 'insert, update, delete'),
    'authenticated cannot write ach_authorizations';
  assert not has_table_privilege('anon', 'public.ach_authorizations', 'select'),
    'anon cannot select ach_authorizations';
  assert not has_table_privilege('authenticated', 'public.bank_admin_uploads', 'select'),
    'authenticated cannot select bank_admin_uploads';
  foreach f in array array[
    'public.bank_create_upload_link(uuid, text, uuid, timestamptz, timestamptz)',
    'public.bank_cancel_upload_link(uuid, timestamptz)',
    'public.ach_remove_authorization(uuid, uuid, timestamptz)',
    'public.bank_start_admin_upload(uuid, uuid, text, text, uuid, timestamptz)',
    'public.bank_complete_admin_upload(uuid, text, text, bigint, timestamptz)',
    'public.bank_claim_admin_upload_sweep(uuid, timestamptz, timestamptz)'
  ] loop
    assert not has_function_privilege('authenticated', f, 'execute'), f || ': not for authenticated';
    assert not has_function_privilege('anon', f, 'execute'), f || ': not for anon';
    assert has_function_privilege('service_role', f, 'execute'), f || ': for the server';
  end loop;
end $$;

insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000bd004', 'Pairco', 'pairco');
set role service_role;

-- The client's file and Kyle's signed form land in the same record; each
-- slot keeps one file, and frees up when that file is deleted.
do $$
declare
  v_auth uuid := public.bank_test_authorization('00000000-0000-0000-0000-0000000bd004');
  v_link uuid;
  v_first uuid := gen_random_uuid();
  v_second uuid := gen_random_uuid();
  r record;
begin
  perform public.bank_create_upload_link(v_auth, repeat('1', 64), null, '2026-12-20 10:00Z', '2026-12-27 10:00Z');
  select id into v_link from public.bank_upload_links where token_hash = repeat('1', 64);
  perform public.bank_start_upload(v_link, '2026-12-20 10:01Z', 'staging/pair');
  perform public.bank_complete_upload(v_link, 'staging/pair', 'pair/check', 'pdf', 100, '2026-12-20 10:02Z');
  assert (select kind from public.bank_documents
          where authorization_id = v_auth and deleted_at is null) = 'bank_document',
    'pair: the client''s file is in the link''s record';

  select * into r from public.bank_create_upload_link(
    v_auth, repeat('2', 64), null, '2026-12-20 10:03Z', '2026-12-27 10:03Z');
  assert r.out_status = 'slot_filled', 'pair: no link while the slot has a file';
  assert public.bank_start_admin_upload(gen_random_uuid(), v_auth, 'bank_document', 'staging/x', null,
    '2026-12-20 10:03Z') = 'slot_filled', 'pair: nor an upload';

  -- Two signed form uploads at once: the first to finish wins.
  assert public.bank_start_admin_upload(v_first, v_auth, 'signed_form', 'staging/f1',
    '00000000-0000-0000-0000-0000000000a1', '2026-12-20 10:04Z') = 'started', 'pair: form starts';
  assert public.bank_start_admin_upload(v_second, v_auth, 'signed_form', 'staging/f2',
    '00000000-0000-0000-0000-0000000000a1', '2026-12-20 10:04Z') = 'started', 'pair: form starts twice';
  select * into r from public.bank_complete_admin_upload(v_first, 'pair/form', 'pdf', 100, '2026-12-20 10:05Z');
  assert r.out_status = 'recorded', 'pair: form recorded';
  select * into r from public.bank_complete_admin_upload(v_first, 'pair/form', 'pdf', 100, '2026-12-20 10:05Z');
  assert r.out_status = 'recorded', 'pair: a retry answers the same';
  select * into r from public.bank_complete_admin_upload(v_second, 'pair/form2', 'pdf', 100, '2026-12-20 10:05Z');
  assert r.out_status = 'slot_filled', 'pair: the second is refused';
  assert (select count(*) from public.bank_documents where authorization_id = v_auth) = 2, 'pair: two files';
  assert (select alerted_at is not null and uploaded_by = '00000000-0000-0000-0000-0000000000a1'
          from public.bank_documents where storage_path = 'pair/form'), 'pair: Kyle''s own upload, no alert due';

  begin
    insert into public.bank_documents (organization_id, authorization_id, kind, storage_path, file_type, file_size)
    values ('00000000-0000-0000-0000-0000000bd004', v_auth, 'signed_form', 'pair/form3', 'pdf', 100);
    assert false, 'pair: expected a unique violation';
  exception when unique_violation then null;
  end;

  select * into r from public.ach_remove_authorization(v_auth, null, '2026-12-20 10:06Z');
  assert r.out_status = 'has_files', 'remove: refused with files';
  update public.bank_documents set deleted_at = '2026-12-20 10:07Z' where authorization_id = v_auth;
  select * into r from public.ach_remove_authorization(v_auth, null, '2026-12-20 10:08Z');
  assert r.out_status = 'has_files', 'remove: refused even once the files are deleted';
  select * into r from public.bank_create_upload_link(
    v_auth, repeat('2', 64), null, '2026-12-20 10:09Z', '2026-12-27 10:09Z');
  assert r.out_status = 'created', 'pair: a deleted file frees its slot';

  -- Uploading the Bank document himself cancels the open link.
  perform public.bank_start_admin_upload('00000000-0000-0000-0000-0000000bdc01', v_auth, 'bank_document',
    'staging/own', null, '2026-12-20 10:10Z');
  select * into r from public.bank_complete_admin_upload(
    '00000000-0000-0000-0000-0000000bdc01', 'pair/own', 'png', 100, '2026-12-20 10:11Z');
  assert r.out_status = 'recorded' and cardinality(r.out_cancelled_link_ids) = 1, 'own: cancels the link';
  assert (select cancelled_at from public.bank_upload_links where token_hash = repeat('2', 64))
    = '2026-12-20 10:11Z', 'own: the link is cancelled';
end $$;

-- Removing an empty record cancels its link and refuses a late upload.
do $$
declare
  v_auth uuid := public.bank_test_authorization('00000000-0000-0000-0000-0000000bd004');
  v_upload uuid := gen_random_uuid();
  v_late uuid := gen_random_uuid();
  r record;
begin
  perform public.bank_create_upload_link(v_auth, repeat('3', 64), null, '2026-12-20 11:00Z', '2026-12-27 11:00Z');
  perform public.bank_start_admin_upload(v_upload, v_auth, 'signed_form', 'staging/r1', null, '2026-12-20 11:00Z');
  select * into r from public.ach_remove_authorization(
    v_auth, '00000000-0000-0000-0000-0000000000a1', '2026-12-20 11:01Z');
  assert r.out_status = 'removed' and cardinality(r.out_cancelled_link_ids) = 1, 'remove: with its link';
  select * into r from public.bank_complete_admin_upload(v_upload, 'r/form', 'pdf', 100, '2026-12-20 11:02Z');
  assert r.out_status = 'closed', 'remove: a late upload is refused';
  select * into r from public.bank_create_upload_link(
    v_auth, repeat('8', 64), null, '2026-12-20 11:02Z', '2026-12-27 11:02Z');
  assert r.out_status = 'not_found', 'remove: no new link';
  assert public.bank_start_admin_upload(gen_random_uuid(), v_auth, 'signed_form', 'staging/r2', null,
    '2026-12-20 11:02Z') = 'not_found', 'remove: no new upload';
  select * into r from public.ach_remove_authorization(v_auth, null, '2026-12-20 11:03Z');
  assert r.out_status = 'not_found', 'remove: once';

  -- The sweep claims an upload only after its two hours, and then it can't finish.
  v_auth := public.bank_test_authorization('00000000-0000-0000-0000-0000000bd004');
  perform public.bank_start_admin_upload(v_late, v_auth, 'signed_form', 'staging/late1', null, '2026-12-20 12:00Z');
  select * into r from public.bank_claim_admin_upload_sweep(v_late, '2026-12-20 12:00Z', '2026-12-20 14:00Z');
  assert not found, 'sweep: not while its slot works';
  select * into r from public.bank_claim_admin_upload_sweep(v_late, '2026-12-20 12:01Z', '2026-12-20 14:01Z');
  assert found and r.out_document_path is null, 'sweep: claimed, nothing kept';
  select * into r from public.bank_complete_admin_upload(v_late, 'late/form', 'pdf', 100, '2026-12-20 12:30Z');
  assert r.out_status = 'closed', 'sweep: a swept upload records nothing';
  select * into r from public.bank_claim_admin_upload_sweep('00000000-0000-0000-0000-0000000bdc01',
    '2026-12-20 14:00Z', '2026-12-20 14:00Z');
  assert r.out_document_path = 'pair/own', 'sweep: returns the kept path';
end $$;

-- A kept file and an open link always have a record.
do $$
begin
  begin
    insert into public.bank_documents (organization_id, storage_path, file_type, file_size)
    values ('00000000-0000-0000-0000-0000000bd004', 'loose', 'pdf', 100);
    assert false, 'loose file: expected a check violation';
  exception when check_violation then null;
  end;
  begin
    insert into public.bank_upload_links (organization_id, token_hash, expires_at)
    values ('00000000-0000-0000-0000-0000000bd004', repeat('0', 64), '2026-12-27 10:00Z');
    assert false, 'loose link: expected a check violation';
  exception when check_violation then null;
  end;
end $$;
reset role;

-- Clients never see ACH authorizations, even their own.
begin;
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-0000-0000-0000000bdb01", "role": "authenticated"}', true) \g /dev/null
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000bdb01', true) \g /dev/null
do $$
begin
  assert (select count(*) from public.ach_authorizations) = 0, 'client: no ACH authorizations';
end $$;
commit;

\o
\echo 'bank_documents tests passed'
