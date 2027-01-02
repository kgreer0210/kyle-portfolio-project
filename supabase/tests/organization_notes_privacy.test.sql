-- Database tests for private client notes
-- (20270102192000_move_organization_notes.sql): organizations.notes, which
-- organization members can read, never holds a note again, and
-- organization_notes stays admin-only. Run with
-- supabase/tests/run-ticket-desk-tests.sh, which copies that migration to
-- /tmp/move_organization_notes.sql in the container so this file can apply
-- it again over existing notes. Any failed assert aborts with a non-zero
-- exit. Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;
reset request.jwt.claims;
reset request.jwt.claim.sub;

-- Everything here is rolled back at the end.
begin;

-- Fixtures: an admin, a member of one client, and that client.
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000e20a1', 'notes-admin@example.test'),
  ('00000000-0000-0000-0000-0000000e20b1', 'notes-member@example.test');
insert into public.profiles (id, email, role) values
  ('00000000-0000-0000-0000-0000000e20a1', 'notes-admin@example.test', 'admin'),
  ('00000000-0000-0000-0000-0000000e20b1', 'notes-member@example.test', 'client');

-- 1. A write to organizations.notes (the previously deployed app inserts
--    one when it creates a client) lands in organization_notes instead.
set local role service_role;
insert into public.organizations (id, name, slug, notes, created_at, updated_at) values
  ('00000000-0000-0000-0000-0000000e2001', 'Notesco', 'notesco',
   'Pays late; ask up front.', '2026-05-01 10:00Z', '2026-05-01 10:00Z'),
  ('00000000-0000-0000-0000-0000000e2002', 'Blankco', 'blankco',
   E' \n\t', '2026-05-01 10:00Z', '2026-05-01 10:00Z'),
  ('00000000-0000-0000-0000-0000000e2003', 'Nullco', 'nullco',
   null, '2026-05-01 10:00Z', '2026-05-01 10:00Z');
do $$
declare
  n public.organization_notes;
begin
  assert not exists (select 1 from public.organizations where notes is not null),
    'insert: organizations.notes stays empty';
  select * into strict n from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2001';
  assert n.body = 'Pays late; ask up front.', 'insert: note moved to organization_notes';
  assert n.created_at = '2026-05-01 10:00Z' and n.updated_at = '2026-05-01 10:00Z',
    'insert: note keeps the client''s creation time';
  assert (select role from public.profiles where id = n.author_id) = 'admin',
    'insert: note is attributed to an admin';
  assert not exists (select 1 from public.organization_notes where organization_id in
    ('00000000-0000-0000-0000-0000000e2002', '00000000-0000-0000-0000-0000000e2003')),
    'insert: blank and missing notes move nothing';

  update public.organizations set notes = 'Second note'
    where id = '00000000-0000-0000-0000-0000000e2001';
  assert (select notes from public.organizations
    where id = '00000000-0000-0000-0000-0000000e2001') is null,
    'update: organizations.notes stays empty';
  assert (select count(*) from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2001') = 2,
    'update: a later note is added, never replacing the first';
  assert (select created_at from public.organization_notes where body = 'Second note')
    > '2026-05-01 10:00Z', 'update: a later note is dated when it was written';

  update public.organizations set billing_type = 'trade'
    where id = '00000000-0000-0000-0000-0000000e2001';
  assert (select count(*) from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2001') = 2,
    'update: other changes add no note';
end $$;
reset role;

insert into public.organization_members (organization_id, user_id, role)
values ('00000000-0000-0000-0000-0000000e2001', '00000000-0000-0000-0000-0000000e20b1', 'owner');

-- 2. Grants and policies: signed-in users may only read (RLS picks admins),
--    visitors get nothing, the service role writes.
do $$
begin
  assert (select relrowsecurity from pg_class where oid = 'public.organization_notes'::regclass),
    'organization_notes: RLS on';
  assert (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'organization_notes') = 1,
    'organization_notes: one policy';
  assert (select qual from pg_policies
    where schemaname = 'public' and tablename = 'organization_notes') = 'is_admin()',
    'organization_notes: the policy is admin-only';
  assert has_table_privilege('authenticated', 'public.organization_notes', 'select'),
    'authenticated selects organization_notes (RLS picks the rows)';
  assert not has_table_privilege('authenticated', 'public.organization_notes',
    'insert, update, delete, truncate'), 'authenticated cannot write organization_notes';
  assert not has_table_privilege('anon', 'public.organization_notes',
    'select, insert, update, delete, truncate'), 'anon has no access to organization_notes';
  assert has_table_privilege('service_role', 'public.organization_notes', 'insert')
    and has_table_privilege('service_role', 'public.organization_notes', 'delete'),
    'service_role writes organization_notes';
  assert not has_function_privilege('authenticated', 'public.move_organization_notes()', 'execute')
    and not has_function_privilege('anon', 'public.move_organization_notes()', 'execute'),
    'the trigger function is not callable by clients';
end $$;

-- 3. A member still reads their organization (the previously deployed
--    membership query selects notes) but sees no note and can write none.
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-0000-0000-0000000e20b1", "role": "authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000e20b1', true);
do $$
declare
  v_notes text;
  v_changed integer;
begin
  select o.notes into strict v_notes
    from public.organization_members m join public.organizations o on o.id = m.organization_id
    where m.user_id = '00000000-0000-0000-0000-0000000e20b1';
  assert v_notes is null, 'member: organizations.notes is empty';
  assert (select count(*) from public.organization_notes) = 0, 'member: reads no organization notes';

  update public.organizations set notes = 'Planted'
    where id = '00000000-0000-0000-0000-0000000e2001';
  get diagnostics v_changed = row_count;
  assert v_changed = 0, 'member: cannot write organizations.notes';
  begin
    insert into public.organizations (name, slug, notes) values ('Planted', 'planted', 'Planted');
    assert false, 'member insert: expected an error';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.organization_notes (organization_id, author_id, body)
    values ('00000000-0000-0000-0000-0000000e2001', '00000000-0000-0000-0000-0000000e20b1', 'Planted');
    assert false, 'member note insert: expected an error';
  exception when insufficient_privilege then null;
  end;
end $$;

-- 4. An admin reads the notes, and a direct admin write is moved too.
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-0000-0000-0000000e20a1", "role": "authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000e20a1', true);
do $$
begin
  assert (select count(*) from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2001') = 2,
    'admin: reads the notes';
  update public.organizations set notes = 'Written by an admin'
    where id = '00000000-0000-0000-0000-0000000e2003';
  assert (select author_id from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2003')
    = '00000000-0000-0000-0000-0000000e20a1', 'admin write: moved and attributed to that admin';
  assert (select notes from public.organizations
    where id = '00000000-0000-0000-0000-0000000e2003') is null,
    'admin write: organizations.notes stays empty';
end $$;
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.jwt.claim.sub', '', true);

-- 5. Applying the migration over existing notes. Put the schema back as it
--    was, seed legacy rows, and apply it again.
delete from public.organization_notes where organization_id in
  ('00000000-0000-0000-0000-0000000e2001', '00000000-0000-0000-0000-0000000e2003');
drop trigger organizations_move_notes on public.organizations;
alter table public.organization_notes alter column author_id set not null;

insert into public.organizations (id, name, slug, notes, created_at, updated_at) values
  ('00000000-0000-0000-0000-0000000e2011', 'Legacyco', 'legacyco',
   E'  Met at the expo.\nWants a new site. ', '2026-04-10 09:00Z', '2026-08-01 09:00Z'),
  ('00000000-0000-0000-0000-0000000e2012', 'Longco', 'longco',
   repeat('x', 12000), '2026-04-11 09:00Z', '2026-04-11 09:00Z'),
  ('00000000-0000-0000-0000-0000000e2013', 'Emptyco', 'emptyco',
   '', '2026-04-12 09:00Z', '2026-04-12 09:00Z');
insert into public.organization_notes (id, organization_id, author_id, body, created_at, updated_at)
values ('00000000-0000-0000-0000-0000000e20f1', '00000000-0000-0000-0000-0000000e2011',
  '00000000-0000-0000-0000-0000000e20a1', 'Already private', '2026-07-10 09:00Z', '2026-07-10 09:00Z');

-- 5a. With no admin profile at all, the notes still move, unattributed.
savepoint no_admin;
update public.profiles set role = 'client' where role = 'admin';
\i /tmp/move_organization_notes.sql
do $$
begin
  assert (select author_id is null from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2012'),
    'no admin: existing note moved without an author';
  insert into public.organizations (id, name, slug, notes)
  values ('00000000-0000-0000-0000-0000000e2014', 'Orphanco', 'orphanco', 'Kept anyway');
  assert (select body from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2014' and author_id is null)
    = 'Kept anyway', 'no admin: a new write is moved without an author';
end $$;
rollback to savepoint no_admin;

-- 5b. The normal case.
\i /tmp/move_organization_notes.sql
-- Applying it twice changes nothing more.
\i /tmp/move_organization_notes.sql
do $$
declare
  n public.organization_notes;
begin
  assert not exists (select 1 from public.organizations where notes is not null),
    'backfill: organizations.notes cleared';
  select * into strict n from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2011'
      and id <> '00000000-0000-0000-0000-0000000e20f1';
  assert n.body = E'  Met at the expo.\nWants a new site. ', 'backfill: text kept exactly';
  assert n.created_at = '2026-04-10 09:00Z' and n.updated_at = '2026-04-10 09:00Z',
    'backfill: note dated when the client was created';
  assert (select role from public.profiles where id = n.author_id) = 'admin',
    'backfill: attributed to an admin';
  assert (select updated_at from public.organizations
    where id = '00000000-0000-0000-0000-0000000e2011') = '2026-08-01 09:00Z',
    'backfill: the client''s updated_at is untouched';
  assert (select body from public.organization_notes
    where id = '00000000-0000-0000-0000-0000000e20f1') = 'Already private',
    'backfill: earlier private notes untouched';
  assert (select char_length(body) from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2012') = 12000,
    'backfill: long notes kept whole';
  assert not exists (select 1 from public.organization_notes
    where organization_id = '00000000-0000-0000-0000-0000000e2013'),
    'backfill: empty notes move nothing';
  assert (select tgenabled from pg_trigger
    where tgrelid = 'public.organizations'::regclass and tgname = 'set_organizations_updated_at') = 'O',
    'backfill: updated_at trigger is back on';
end $$;

rollback;

\o
\echo 'organization_notes_privacy tests passed'
