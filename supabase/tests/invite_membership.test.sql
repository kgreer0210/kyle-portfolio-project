-- Database tests for portal invite memberships
-- (20270102192006_atomic_invite_membership.sql). Run with
-- supabase/tests/run-ticket-desk-tests.sh. The race needs committed
-- fixtures, which are removed at the end. Any failed assert aborts with a
-- non-zero exit. Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

-- Fixtures: a new person, one who already belongs to two clients, a
-- disabled one, one whose stored email is out of date, one for the race,
-- and an account with no profile.
insert into auth.users (id, email)
values
  ('00000000-0000-0000-0000-00000017c001', 'l7-new@example.test'),
  ('00000000-0000-0000-0000-00000017c002', 'l7-several@example.test'),
  ('00000000-0000-0000-0000-00000017c003', 'l7-disabled@example.test'),
  ('00000000-0000-0000-0000-00000017c004', 'l7-current@example.test'),
  ('00000000-0000-0000-0000-00000017c005', 'l7-race@example.test'),
  ('00000000-0000-0000-0000-00000017c006', 'l7-noprofile@example.test');
insert into public.profiles (id, email, role, status)
values
  ('00000000-0000-0000-0000-00000017c001', 'l7-new@example.test', 'client', 'invited'),
  ('00000000-0000-0000-0000-00000017c002', 'l7-several@example.test', 'client', 'active'),
  ('00000000-0000-0000-0000-00000017c003', 'l7-disabled@example.test', 'client', 'disabled'),
  ('00000000-0000-0000-0000-00000017c004', 'l7-old@example.test', 'client', 'invited'),
  ('00000000-0000-0000-0000-00000017c005', 'l7-race@example.test', 'client', 'active');
insert into public.organizations (id, name, slug)
values
  ('00000000-0000-0000-0000-000000170001', 'L7 One', 'l7-one'),
  ('00000000-0000-0000-0000-000000170002', 'L7 Two', 'l7-two'),
  ('00000000-0000-0000-0000-000000170003', 'L7 Three', 'l7-three');
insert into public.organization_members (organization_id, user_id, role)
values
  ('00000000-0000-0000-0000-000000170001', '00000000-0000-0000-0000-00000017c002', 'member'),
  ('00000000-0000-0000-0000-000000170002', '00000000-0000-0000-0000-00000017c002', 'owner');

create function pg_temp.held(p_user uuid) returns text language sql as $$
  select coalesce(string_agg(o.slug || ':' || m.role, ',' order by o.slug), '')
  from public.organization_members m
  join public.organizations o on o.id = m.organization_id
  where m.user_id = p_user;
$$;

-- Only the server may call either function.
do $$
declare
  f regprocedure;
begin
  foreach f in array array['public.save_invite_membership(uuid, uuid)'::regprocedure,
    'public.find_invite_profile_ids(text)'::regprocedure] loop
    assert has_function_privilege('service_role', f, 'execute'), f || ': for the server';
    assert not has_function_privilege('authenticated', f, 'execute'), f || ': not for authenticated';
    assert not has_function_privilege('anon', f, 'execute'), f || ': not for anon';
    assert (select proconfig = array['search_path=""'] from pg_proc where oid = f),
      f || ': empty search_path';
  end loop;
end $$;

set role service_role;

do $$
declare
  one constant uuid := '00000000-0000-0000-0000-000000170001';
  two constant uuid := '00000000-0000-0000-0000-000000170002';
  three constant uuid := '00000000-0000-0000-0000-000000170003';
  fresh constant uuid := '00000000-0000-0000-0000-00000017c001';
  several constant uuid := '00000000-0000-0000-0000-00000017c002';
  disabled constant uuid := '00000000-0000-0000-0000-00000017c003';
  stale constant uuid := '00000000-0000-0000-0000-00000017c004';
begin
  -- A first membership is saved as owner; saving it again changes nothing.
  assert public.save_invite_membership(fresh, one), 'first membership is saved';
  assert public.save_invite_membership(fresh, one), 'the same membership again is accepted';
  assert pg_temp.held(fresh) = 'l7-one:owner', 'one owner membership: ' || pg_temp.held(fresh);

  -- A second client is refused.
  assert not public.save_invite_membership(fresh, two), 'a second client is refused';
  assert pg_temp.held(fresh) = 'l7-one:owner', 'the refusal saved nothing';

  -- Someone who already belongs to several clients keeps them all.
  assert public.save_invite_membership(several, one), 'resend for the first of several';
  assert public.save_invite_membership(several, two), 'resend for the second of several';
  assert not public.save_invite_membership(several, three), 'no further client is added';
  assert pg_temp.held(several) = 'l7-one:member,l7-two:owner',
    'existing memberships are unchanged: ' || pg_temp.held(several);

  -- A disabled profile gets nothing, even for a client it belongs to.
  assert not public.save_invite_membership(disabled, one), 'disabled profile is refused';
  assert pg_temp.held(disabled) = '', 'nothing saved for a disabled profile';
  insert into public.organization_members (organization_id, user_id) values (one, disabled);
  assert not public.save_invite_membership(disabled, one), 'disabled member is refused';

  -- No profile, no membership.
  begin
    perform public.save_invite_membership('00000000-0000-0000-0000-00000017c006', one);
    assert false, 'a missing profile must fail';
  exception when no_data_found then null;
  end;

  -- Profiles are found by the address their account signs in with.
  assert public.find_invite_profile_ids('l7-current@example.test') = array[stale],
    'found by the sign-in address';
  assert public.find_invite_profile_ids('L7-Current@Example.test') = array[stale],
    'case is ignored';
  assert public.find_invite_profile_ids('l7-old@example.test') = '{}', 'the stale address finds nobody';
  assert public.find_invite_profile_ids('l7-noprofile@example.test') = '{}', 'no profile, no match';
  assert public.find_invite_profile_ids('l7-%@example.test') = '{}', 'no pattern matching';
end $$;

reset role;

-- Race: two invites for one person to different clients. The second waits
-- for the first and is then refused.
create extension if not exists dblink;
select dblink_connect('invite_racer', :'race_dsn') \g /dev/null
select dblink_exec('invite_racer', 'set role service_role') \g /dev/null
begin;
set local role service_role;
do $$
begin
  assert public.save_invite_membership('00000000-0000-0000-0000-00000017c005',
    '00000000-0000-0000-0000-000000170001'), 'race: the first invite is saved';
end $$;
select dblink_send_query('invite_racer', $q$
  select public.save_invite_membership('00000000-0000-0000-0000-00000017c005',
    '00000000-0000-0000-0000-000000170002')
$q$) \g /dev/null
select pg_sleep(0.5) \g /dev/null
do $$
begin
  assert dblink_is_busy('invite_racer') = 1, 'race: the second invite waits for the first';
end $$;
commit;
do $$
declare
  v_saved boolean;
begin
  select saved into strict v_saved from dblink_get_result('invite_racer') as t(saved boolean);
  assert v_saved = false, 'race: the second invite is refused';
  assert pg_temp.held('00000000-0000-0000-0000-00000017c005') = 'l7-one:owner',
    'race: only the first membership exists';
end $$;
select dblink_disconnect('invite_racer') \g /dev/null

delete from public.organizations where slug like 'l7-%';
delete from auth.users where email like 'l7-%@example.test';

\o
\echo 'invite_membership tests passed'
