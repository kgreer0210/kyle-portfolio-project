-- A disabled profile loses its database access.
--
-- is_admin() and is_organization_member() (from the already-applied
-- 20260407113000_create_crm_portal.sql) ignored profiles.status, so a
-- disabled admin or client kept every row their policies admit. Both now
-- answer false for a disabled profile; invited and active profiles are
-- unchanged. create or replace keeps each function's owner and grants.
--
-- To undo, restore the two functions and the policy from that migration.

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and role = 'admin'
      and status <> 'disabled'
  );
$$;

create or replace function public.is_organization_member(target_organization uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.organization_members m
    join public.profiles p on p.id = m.user_id
    where m.organization_id = target_organization
      and m.user_id = auth.uid()
      and p.status <> 'disabled'
  );
$$;

grant execute on function public.is_admin() to authenticated;
grant execute on function public.is_organization_member(uuid) to authenticated;

-- `user_id = auth.uid()` let a disabled member still read their own
-- memberships. is_organization_member() already covers those rows for
-- everyone else. profiles_select_self_or_admin stays: middleware reads the
-- caller's own status through it.
alter policy "organization_members_select_member_or_admin"
on public.organization_members
using (
  public.is_admin()
  or public.is_organization_member(organization_id)
);
