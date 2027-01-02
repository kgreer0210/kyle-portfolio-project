-- Portal invites (src/lib/crm-invites.ts): check and save a membership in
-- one step, and find a profile by the address its account signs in with.
--
-- There is deliberately no unique constraint on organization_members.user_id:
-- people who already belong to several clients keep every membership.
--
-- To undo, drop both functions.

-- Saves the person's membership of this client as owner. Answers true when
-- they are a member afterwards (also when they already were, whatever else
-- they belong to) and false, saving nothing, when their profile is disabled
-- or they belong only to other clients. Existing rows are never changed.
create or replace function public.save_invite_membership(
  p_user_id uuid,
  p_organization_id uuid
)
returns boolean
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_status public.profile_status;
begin
  -- One invite per person until this transaction ends. The reads after it
  -- see what the previous holder committed.
  perform pg_advisory_xact_lock(
    hashtextextended('organization_members:' || p_user_id::text, 0)
  );

  -- Holds off a revocation until the membership is saved.
  select p.status into v_status
  from public.profiles p
  where p.id = p_user_id
  for share;
  if not found then
    raise exception 'profile not found' using errcode = 'P0002';
  end if;
  if v_status = 'disabled' then
    return false;
  end if;

  if exists (
    select 1 from public.organization_members m
    where m.user_id = p_user_id and m.organization_id = p_organization_id
  ) then
    return true;
  end if;

  if exists (
    select 1 from public.organization_members m
    where m.user_id = p_user_id
  ) then
    return false;
  end if;

  insert into public.organization_members (organization_id, user_id, role)
  values (p_organization_id, p_user_id, 'owner')
  on conflict (organization_id, user_id) do nothing;
  return true;
end;
$$;

revoke execute on function public.save_invite_membership(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.save_invite_membership(uuid, uuid) to service_role;

-- The profiles whose account signs in with this address, whatever email the
-- profile stores. Security definer because the service role can't read
-- auth.users; only profile IDs leave the function.
create or replace function public.find_invite_profile_ids(p_email text)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(p.id order by p.id), '{}'::uuid[])
  from auth.users u
  join public.profiles p on p.id = u.id
  where lower(u.email) = lower(p_email);
$$;

revoke execute on function public.find_invite_profile_ids(text)
  from public, anon, authenticated;
grant execute on function public.find_invite_profile_ids(text) to service_role;
