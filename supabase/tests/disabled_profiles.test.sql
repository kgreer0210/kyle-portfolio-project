-- Database tests for disabled profiles
-- (20270102192000_disabled_profiles_lose_access.sql). Run with
-- supabase/tests/run-ticket-desk-tests.sh. Everything runs in one
-- transaction that is rolled back. Any failed assert aborts with a non-zero
-- exit. Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;
begin;

-- Fixtures: an admin, a client in two organizations, and a third
-- organization the client doesn't belong to.
insert into auth.users (id, email)
values
  ('00000000-0000-0000-0000-0000000d0a01', 'm2-admin@example.test'),
  ('00000000-0000-0000-0000-0000000d0c01', 'm2-client@example.test');
insert into public.profiles (id, email, role)
values
  ('00000000-0000-0000-0000-0000000d0a01', 'm2-admin@example.test', 'admin'),
  ('00000000-0000-0000-0000-0000000d0c01', 'm2-client@example.test', 'client');
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-0000000d0001', 'M2 One', 'm2-one'),
  ('00000000-0000-0000-0000-0000000d0002', 'M2 Two', 'm2-two'),
  ('00000000-0000-0000-0000-0000000d0003', 'M2 Three', 'm2-three');
insert into public.organization_members (organization_id, user_id)
values
  ('00000000-0000-0000-0000-0000000d0001', '00000000-0000-0000-0000-0000000d0c01'),
  ('00000000-0000-0000-0000-0000000d0002', '00000000-0000-0000-0000-0000000d0c01');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values
  ('00000000-0000-0000-0000-0000000d0f01', '00000000-0000-0000-0000-0000000d0001', null,
    'portal', 'open', 'One', 'one'),
  ('00000000-0000-0000-0000-0000000d0f02', '00000000-0000-0000-0000-0000000d0002', null,
    'portal', 'open', 'Two', 'two');
-- The storage service grants this in a real project; the stub doesn't.
grant select on storage.objects to authenticated;
insert into storage.objects (bucket_id, name)
values ('ticket-attachments', '00000000-0000-0000-0000-0000000d0001/file.pdf');

-- What the signed-in user can reach of the fixtures.
create function pg_temp.reach() returns jsonb language plpgsql as $$
declare
  inserted boolean := true;
  replied boolean := true;
  changed integer;
begin
  begin
    insert into public.tickets (organization_id, created_by, title, description)
    values ('00000000-0000-0000-0000-0000000d0001', auth.uid(), 'Probe', 'probe');
    raise exception 'undo' using errcode = 'P0002';
  exception
    when no_data_found then null;
    when insufficient_privilege then inserted := false;
  end;
  begin
    insert into public.ticket_messages (ticket_id, organization_id, author_id, body, visibility)
    values ('00000000-0000-0000-0000-0000000d0f01', '00000000-0000-0000-0000-0000000d0001',
      auth.uid(), 'probe', 'public');
    raise exception 'undo' using errcode = 'P0002';
  exception
    when no_data_found then null;
    when insufficient_privilege then replied := false;
  end;
  update public.profiles set status = 'active', role = 'admin' where id = auth.uid();
  get diagnostics changed = row_count;
  return jsonb_build_object(
    'is_admin', public.is_admin(),
    'is_member', public.is_organization_member('00000000-0000-0000-0000-0000000d0001'),
    'is_member_2', public.is_organization_member('00000000-0000-0000-0000-0000000d0002'),
    'is_member_3', public.is_organization_member('00000000-0000-0000-0000-0000000d0003'),
    'organizations', (select count(*) from public.organizations where slug like 'm2-%'),
    'memberships', (select count(*) from public.organization_members
      where user_id = '00000000-0000-0000-0000-0000000d0c01'),
    'tickets', (select count(*) from public.tickets where id in
      ('00000000-0000-0000-0000-0000000d0f01', '00000000-0000-0000-0000-0000000d0f02')),
    'files', (select count(*) from storage.objects
      where name = '00000000-0000-0000-0000-0000000d0001/file.pdf'),
    'other_profiles', (select count(*) from public.profiles where id <> auth.uid() and id in
      ('00000000-0000-0000-0000-0000000d0a01', '00000000-0000-0000-0000-0000000d0c01')),
    'own_profile', (select count(*) from public.profiles where id = auth.uid()),
    'inserted', inserted,
    'replied', replied,
    'changed_own_profile', changed > 0
  );
end $$;

create function pg_temp.reach_as(p_user uuid, p_status public.profile_status) returns jsonb
language plpgsql as $$
declare
  result jsonb;
begin
  update public.profiles set status = p_status where id = p_user;
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', p_user::text, true);
  set local role authenticated;
  result := pg_temp.reach();
  reset role;
  return result;
end $$;

-- The helpers keep their security settings and grants.
do $$
declare
  f regprocedure;
begin
  foreach f in array array['public.is_admin()'::regprocedure,
    'public.is_organization_member(uuid)'::regprocedure] loop
    assert (select prosecdef and provolatile = 's' and proconfig = array['search_path=public']
      from pg_proc where oid = f), f || ': stable security definer with search_path=public';
    assert has_function_privilege('authenticated', f, 'execute'), f || ': for authenticated';
    assert has_function_privilege('service_role', f, 'execute'), f || ': for the server';
  end loop;
end $$;

-- Invited and active profiles keep their access.
do $$
declare
  s public.profile_status;
  r jsonb;
begin
  foreach s in array array['invited', 'active']::public.profile_status[] loop
    r := pg_temp.reach_as('00000000-0000-0000-0000-0000000d0c01', s);
    assert r = '{"is_admin": false, "is_member": true, "is_member_2": true, "is_member_3": false,
      "organizations": 2, "memberships": 2, "tickets": 2, "files": 1, "other_profiles": 0,
      "own_profile": 1, "inserted": true, "replied": true, "changed_own_profile": false}'::jsonb,
      s || ' client: ' || r::text;
    r := pg_temp.reach_as('00000000-0000-0000-0000-0000000d0a01', s);
    assert r = '{"is_admin": true, "is_member": false, "is_member_2": false, "is_member_3": false,
      "organizations": 3, "memberships": 2, "tickets": 2, "files": 1, "other_profiles": 1,
      "own_profile": 1, "inserted": true, "replied": true, "changed_own_profile": true}'::jsonb,
      s || ' admin: ' || r::text;
  end loop;
end $$;

-- Disabled profiles reach nothing but their own profile row, and can't
-- change it.
do $$
declare
  u uuid;
  r jsonb;
begin
  foreach u in array array['00000000-0000-0000-0000-0000000d0a01',
    '00000000-0000-0000-0000-0000000d0c01']::uuid[] loop
    r := pg_temp.reach_as(u, 'disabled');
    assert r = '{"is_admin": false, "is_member": false, "is_member_2": false, "is_member_3": false,
      "organizations": 0, "memberships": 0, "tickets": 0, "files": 0, "other_profiles": 0,
      "own_profile": 1, "inserted": false, "replied": false, "changed_own_profile": false}'::jsonb,
      'disabled ' || u || ': ' || r::text;
    assert (select status from public.profiles where id = u) = 'disabled', 'still disabled';
  end loop;
end $$;

-- Access returns when the profile is active again.
do $$
begin
  assert (pg_temp.reach_as('00000000-0000-0000-0000-0000000d0c01', 'active') ->> 'tickets')::int = 2,
    'client access returns';
  assert (pg_temp.reach_as('00000000-0000-0000-0000-0000000d0a01', 'active') ->> 'is_admin')::boolean,
    'admin access returns';
end $$;

rollback;

\o
\echo 'disabled_profiles tests passed'
