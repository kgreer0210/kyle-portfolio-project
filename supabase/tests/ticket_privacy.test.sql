-- Database tests for Ticket privacy: the signed-in connection only reads
-- Tickets, messages and attachments
-- (20270102191000_ticket_writes_service_role_only.sql), and members read
-- only public files (20270102191100_ticket_attachment_storage_read.sql). Run with
-- supabase/tests/run-ticket-desk-tests.sh on the same throwaway database.
-- Everything here is rolled back. Any failed assert aborts with a non-zero
-- exit. Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

begin;

-- The runner's stub of storage.objects has no grants; Supabase Storage
-- gives the signed-in roles all of them and relies on RLS.
grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;

-- Fixtures: an admin, two clients with one member each, and a signed-in
-- user who belongs to neither.
insert into auth.users (id, email)
values
  ('7e000000-0000-0000-0000-0000000000a1', 'privacy-admin@example.test'),
  ('7e000000-0000-0000-0000-0000000000b1', 'privacy-one@example.test'),
  ('7e000000-0000-0000-0000-0000000000b2', 'privacy-two@example.test'),
  ('7e000000-0000-0000-0000-0000000000b3', 'privacy-none@example.test');
insert into public.profiles (id, email, role)
values
  ('7e000000-0000-0000-0000-0000000000a1', 'privacy-admin@example.test', 'admin'),
  ('7e000000-0000-0000-0000-0000000000b1', 'privacy-one@example.test', 'client'),
  ('7e000000-0000-0000-0000-0000000000b2', 'privacy-two@example.test', 'client'),
  ('7e000000-0000-0000-0000-0000000000b3', 'privacy-none@example.test', 'client');
insert into public.organizations (id, name, slug)
values
  ('7e000000-0000-0000-0000-00000000c001', 'Privacy One', 'privacy-one'),
  ('7e000000-0000-0000-0000-00000000c002', 'Privacy Two', 'privacy-two');
insert into public.organization_members (organization_id, user_id)
values
  ('7e000000-0000-0000-0000-00000000c001', '7e000000-0000-0000-0000-0000000000b1'),
  ('7e000000-0000-0000-0000-00000000c002', '7e000000-0000-0000-0000-0000000000b2');

-- Short names for the fixture IDs.
create function pg_temp.fid(p_suffix text) returns uuid language sql immutable as $$
  select ('7e000000-0000-0000-0000-' || lpad(p_suffix, 12, '0'))::uuid
$$;

-- Act as a signed-in user (or as the owner again with null).
create function pg_temp.act_as(p_suffix text) returns void language plpgsql as $$
declare
  v_sub text := coalesce(pg_temp.fid(p_suffix)::text, '');
begin
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claim.sub', v_sub, true);
  perform set_config('request.jwt.claims',
    case when p_suffix is null then ''
      else json_build_object('sub', v_sub, 'role', 'authenticated')::text end, true);
  if p_suffix is not null then
    perform set_config('role', 'authenticated', true);
  end if;
end $$;

-- A statement must be refused for lack of privilege.
create function pg_temp.refused(p_sql text, p_label text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when insufficient_privilege then
    return;
  end;
  assert false, p_label || ': expected permission denied';
end $$;

-- Stores a file the way the upload does (no visibility in its metadata).
create function pg_temp.store(p_path text, p_bucket text default 'ticket-attachments')
returns text language plpgsql as $$
begin
  insert into storage.objects (bucket_id, name, metadata)
  values (p_bucket, p_path, '{"mimetype": "image/png", "size": 10}');
  return p_path;
end $$;

-- Records an attachment row.
create function pg_temp.attach(p_org text, p_ticket text, p_message text, p_path text,
  p_visibility public.ticket_message_visibility default 'public')
returns void language sql as $$
  insert into public.ticket_attachments
    (organization_id, ticket_id, message_id, uploaded_by, visibility, storage_path, file_name, file_size)
  values (pg_temp.fid(p_org), pg_temp.fid(p_ticket), pg_temp.fid(p_message), pg_temp.fid('a1'),
    p_visibility, p_path, 'file.png', 10)
$$;

-- The path layout uploadTicketAttachments writes.
create function pg_temp.path(p_org text, p_ticket text, p_message text, p_file text)
returns text language sql immutable as $$
  select concat_ws('/', pg_temp.fid(p_org), pg_temp.fid(p_ticket),
    coalesce(pg_temp.fid(p_message)::text, 'root'), p_file)
$$;

insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values
  (pg_temp.fid('f1'), pg_temp.fid('c001'), pg_temp.fid('b1'), 'portal', 'open', 'One', 'first'),
  (pg_temp.fid('f2'), pg_temp.fid('c001'), pg_temp.fid('b1'), 'portal', 'open', 'One again', 'second'),
  (pg_temp.fid('f3'), pg_temp.fid('c002'), pg_temp.fid('b2'), 'portal', 'open', 'Two', 'theirs');
insert into public.ticket_messages (id, ticket_id, organization_id, author_id, visibility, body)
values
  (pg_temp.fid('e1'), pg_temp.fid('f1'), pg_temp.fid('c001'), pg_temp.fid('a1'), 'public', 'On it'),
  (pg_temp.fid('e2'), pg_temp.fid('f1'), pg_temp.fid('c001'), pg_temp.fid('a1'), 'internal', 'Note'),
  (pg_temp.fid('e3'), pg_temp.fid('f2'), pg_temp.fid('c001'), pg_temp.fid('a1'), 'public', 'Other Ticket'),
  (pg_temp.fid('e4'), pg_temp.fid('f3'), pg_temp.fid('c002'), pg_temp.fid('a1'), 'public', 'Theirs');
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c001', 'f1', null, 'root.png')));
select pg_temp.attach('c001', 'f1', 'e1', pg_temp.store(pg_temp.path('c001', 'f1', 'e1', 'reply.png')));
select pg_temp.attach('c001', 'f1', 'e2', pg_temp.store(pg_temp.path('c001', 'f1', 'e2', 'note.png')), 'internal');
select pg_temp.attach('c002', 'f3', 'e4', pg_temp.store(pg_temp.path('c002', 'f3', 'e4', 'theirs.png')));

-- 1. A member can't write Tickets, messages or attachments directly.
select pg_temp.act_as('b1');
do $$
begin
  perform pg_temp.refused($q$
    insert into public.tickets (organization_id, created_by, status, priority, title, description)
    values (pg_temp.fid('c001'), pg_temp.fid('b1'), 'done', 'high', 'Forged', 'x')$q$,
    'member ticket insert');
  perform pg_temp.refused($q$
    insert into public.ticket_messages (ticket_id, organization_id, author_id, visibility, is_system, body)
    values (pg_temp.fid('f1'), pg_temp.fid('c001'), pg_temp.fid('b1'), 'public', true, 'Forged')$q$,
    'member message insert');
  perform pg_temp.refused($q$
    insert into public.ticket_attachments
      (ticket_id, organization_id, uploaded_by, visibility, storage_path, file_name, file_size)
    values (pg_temp.fid('f1'), pg_temp.fid('c001'), pg_temp.fid('b1'), 'public',
      pg_temp.path('c002', 'f3', null, 'forged.png'), 'forged.png', 1)$q$,
    'member attachment insert');
  perform pg_temp.refused($q$update public.tickets set priority = 'high'$q$, 'member ticket update');
  perform pg_temp.refused($q$update public.ticket_messages set body = 'x'$q$, 'member message update');
  perform pg_temp.refused($q$update public.ticket_attachments set storage_path = 'x'$q$,
    'member attachment update');
  perform pg_temp.refused($q$delete from public.tickets$q$, 'member ticket delete');
  perform pg_temp.refused($q$delete from public.ticket_messages$q$, 'member message delete');
  perform pg_temp.refused($q$delete from public.ticket_attachments$q$, 'member attachment delete');
end $$;

-- 2. Nor can a member add, overwrite or remove files in the bucket.
do $$
declare
  v_rows integer;
begin
  perform pg_temp.refused($q$
    insert into storage.objects (bucket_id, name)
    values ('ticket-attachments', pg_temp.path('c001', 'f1', null, 'forged.png'))$q$,
    'member file insert');
  update storage.objects set metadata = '{"overwritten": true}' where bucket_id = 'ticket-attachments';
  get diagnostics v_rows = row_count;
  assert v_rows = 0, 'member file update: expected no rows';
  delete from storage.objects where bucket_id = 'ticket-attachments';
  get diagnostics v_rows = row_count;
  assert v_rows = 0, 'member file delete: expected no rows';
end $$;

-- 3. Members still read their own organization's rows, and only public ones.
do $$
begin
  assert (select count(*) from public.tickets) = 2, 'member reads own Tickets only';
  assert (select count(*) from public.ticket_messages) = 2, 'member reads own public messages only';
  assert not exists (select 1 from public.ticket_messages where visibility = 'internal'),
    'member reads no internal notes';
  assert (select count(*) from public.ticket_attachments) = 2, 'member reads own public attachments only';
end $$;
select pg_temp.act_as(null);

-- 4. No write grant (table or column) and no write policy is left for the
--    client roles; the service role keeps what the desk needs.
do $$
declare
  v_role text;
  v_table text;
  v_privilege text;
begin
  foreach v_table in array array['public.tickets', 'public.ticket_messages', 'public.ticket_attachments'] loop
    assert has_table_privilege('authenticated', v_table, 'select'), v_table || ': authenticated can select';
    assert has_table_privilege('service_role', v_table, 'select'), v_table || ': service_role can select';
    assert has_table_privilege('service_role', v_table, 'insert'), v_table || ': service_role can insert';
    assert has_any_column_privilege('service_role', v_table, 'update'), v_table || ': service_role can update';
    foreach v_role in array array['anon', 'authenticated'] loop
      foreach v_privilege in array array['insert', 'update', 'references'] loop
        assert not has_any_column_privilege(v_role, v_table, v_privilege),
          format('%s: %s has no %s on any column', v_table, v_role, v_privilege);
      end loop;
      foreach v_privilege in array array['delete', 'truncate', 'trigger'] loop
        assert not has_table_privilege(v_role, v_table, v_privilege),
          format('%s: %s has no %s', v_table, v_role, v_privilege);
      end loop;
    end loop;
  end loop;
  assert not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename in ('tickets', 'ticket_messages', 'ticket_attachments')
      and cmd <> 'SELECT'
  ), 'only select policies remain on the Ticket tables';
  assert not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects' and cmd <> 'SELECT'
      and (coalesce(qual, '') || coalesce(with_check, '')) like '%ticket-attachments%'
  ), 'only select policies remain on the bucket';
end $$;

-- 5. The desk's writes still work through the service role.
set local role service_role;
do $$
declare
  v_ticket uuid;
  v_message uuid;
begin
  insert into public.tickets (organization_id, created_by, channel, title, description)
  values (pg_temp.fid('c001'), pg_temp.fid('b1'), 'portal', 'Desk', 'x') returning id into v_ticket;
  update public.tickets set priority = 'high' where id = v_ticket;
  insert into public.ticket_messages (ticket_id, organization_id, author_id, body)
  values (v_ticket, pg_temp.fid('c001'), pg_temp.fid('b1'), 'Desk reply') returning id into v_message;
  insert into public.ticket_attachments
    (ticket_id, organization_id, message_id, uploaded_by, storage_path, file_name, file_size)
  values (v_ticket, pg_temp.fid('c001'), v_message, pg_temp.fid('b1'),
    concat_ws('/', pg_temp.fid('c001'), v_ticket, v_message, 'desk.png'), 'desk.png', 1);
  assert (select priority from public.tickets where id = v_ticket) = 'high', 'service_role writes';
end $$;
reset role;

-- 6. Files in the bucket: a member reads only those with a consistent,
--    public attachment row in their own organization.
create function pg_temp.files() returns text[] language sql as $$
  select coalesce(array_agg(regexp_replace(name, '^.*/', '') order by name), '{}')
  from storage.objects where name like '7e000000-%' or name = 'loose.png'
$$;

-- Legitimate files with the characters the upload keeps.
select pg_temp.attach('c001', 'f2', 'e3',
  pg_temp.store(pg_temp.path('c001', 'f2', 'e3', '0b9e7c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b-Scan_v1..final-2.PDF')));

-- An internal file on the Ticket itself, and one no row describes (an
-- upload whose row was never saved).
select pg_temp.attach('c001', 'f1', null,
  pg_temp.store(pg_temp.path('c001', 'f1', null, 'internal-root.png')), 'internal');
select pg_temp.store(pg_temp.path('c001', 'f1', 'e2', 'orphan.png'));

-- Mismatched or forged public rows.
-- A public row on an internal note.
select pg_temp.attach('c001', 'f1', 'e2', pg_temp.store(pg_temp.path('c001', 'f1', 'e2', 'on-note.png')));
-- An internal note's file claimed as the Ticket's own, or as a public reply's.
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c001', 'f1', 'e2', 'as-root.png')));
select pg_temp.attach('c001', 'f1', 'e1', pg_temp.store(pg_temp.path('c001', 'f1', 'e2', 'as-reply.png')));
-- A row in one organization naming another organization's file.
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c002', 'f3', null, 'cross-org.png')));
-- A row naming another organization's Ticket.
select pg_temp.attach('c001', 'f3', null, pg_temp.store(pg_temp.path('c001', 'f3', null, 'foreign-ticket.png')));
select pg_temp.attach('c001', 'f3', null, pg_temp.store(pg_temp.path('c002', 'f3', null, 'foreign-ticket-2.png')));
-- A row naming another Ticket's folder in the same organization.
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c001', 'f2', null, 'other-ticket.png')));
-- A row naming a message of another Ticket.
select pg_temp.attach('c001', 'f1', 'e3', pg_temp.store(pg_temp.path('c001', 'f1', 'e3', 'other-message.png')));
select pg_temp.attach('c001', 'f1', 'e4', pg_temp.store(pg_temp.path('c001', 'f1', 'e4', 'foreign-message.png')));
-- A message whose own organization differs from its Ticket's.
insert into public.ticket_messages (id, ticket_id, organization_id, author_id, visibility, body)
values (pg_temp.fid('e5'), pg_temp.fid('f1'), pg_temp.fid('c002'), pg_temp.fid('a1'), 'public', 'Mismatched');
select pg_temp.attach('c001', 'f1', 'e5', pg_temp.store(pg_temp.path('c001', 'f1', 'e5', 'message-org.png')));
-- Paths outside the layout.
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c001', 'f1', null, 'nested/deep.png')));
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c001', 'f1', null, '..')));
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c001', 'f1', null, '%2e%2e%2fx.png')));
-- A row for another bucket, and a file still marked internal in its metadata.
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c001', 'f1', null, 'other-bucket.png')));
update public.ticket_attachments set bucket_id = 'elsewhere' where storage_path like '%/other-bucket.png';
select pg_temp.attach('c001', 'f1', null, pg_temp.store(pg_temp.path('c001', 'f1', null, 'marked.png')));
update storage.objects set metadata = '{"visibility": "internal"}' where name like '%/marked.png';
-- The same path in another bucket stays closed.
insert into storage.buckets (id, name) values ('privacy-other', 'privacy-other');
select pg_temp.store(pg_temp.path('c001', 'f1', null, 'root.png'), 'privacy-other');

select pg_temp.act_as('b1');
do $$
begin
  assert not ('note.png' = any (pg_temp.files())), 'member cannot read a file on an internal note';
  assert not ('internal-root.png' = any (pg_temp.files())), 'member cannot read an internal file';
  assert not ('orphan.png' = any (pg_temp.files())), 'member cannot read a file without a row';
  assert pg_temp.files() = array[
    'reply.png', 'root.png', '0b9e7c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b-Scan_v1..final-2.PDF'],
    'member reads exactly the consistent public files, got ' || pg_temp.files()::text;
  assert not exists (select 1 from storage.objects where bucket_id <> 'ticket-attachments'),
    'member reads no other bucket';
end $$;

select pg_temp.act_as('b2');
do $$
begin
  assert pg_temp.files() = array['theirs.png'],
    'other member reads only their own file, got ' || pg_temp.files()::text;
end $$;

select pg_temp.act_as('b3');
do $$
begin
  assert pg_temp.files() = '{}', 'a non-member reads no files';
end $$;

-- A member of both organizations still can't use a mismatched row.
select pg_temp.act_as(null);
insert into public.organization_members (organization_id, user_id)
values (pg_temp.fid('c001'), pg_temp.fid('b3')), (pg_temp.fid('c002'), pg_temp.fid('b3'));
select pg_temp.act_as('b3');
do $$
begin
  assert pg_temp.files() = array[
    'reply.png', 'root.png', '0b9e7c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b-Scan_v1..final-2.PDF', 'theirs.png'],
    'a member of both reads only consistent files, got ' || pg_temp.files()::text;
end $$;

-- A path with no organization folder is hidden without an error.
select pg_temp.act_as(null);
select pg_temp.attach('c001', 'f1', null, pg_temp.store('loose.png'));
select pg_temp.act_as('b1');
do $$
begin
  assert cardinality(pg_temp.files()) = 3, 'a path outside any folder is hidden';
end $$;

-- Admins read every file in the bucket.
select pg_temp.act_as('a1');
do $$
begin
  assert cardinality(pg_temp.files()) = 23, 'admin reads every file, got ' || cardinality(pg_temp.files());
  assert 'note.png' = any (pg_temp.files()) and 'orphan.png' = any (pg_temp.files()),
    'admin reads internal and unmatched files';
  assert not exists (select 1 from storage.objects where bucket_id = 'privacy-other'),
    'the policy opens no other bucket';
end $$;
select pg_temp.act_as(null);

set local role anon;
do $$
begin
  assert pg_temp.files() = '{}', 'anon reads no files';
end $$;
reset role;

rollback;

\o
\echo 'ticket_privacy tests passed'
