-- Client setup's "internal context" notes were stored in
-- organizations.notes, which organization members can read. Move them to
-- the admin-only organization_notes table and keep organizations.notes
-- empty from now on.
--
-- The column itself stays: the app deployed before this migration selects
-- it in the portal's membership query and writes it when creating a client.
-- The trigger below moves any such write, so that app keeps working after
-- this migration and shows the moved notes in its Notes tab.
--
-- Apply this migration before deploying the code that ships with it. That
-- code no longer reads organizations.notes, so deploying it first hides
-- existing notes from the admin client page until this migration runs.

-- 1. organization_notes.author_id may be null. organizations.notes never
--    recorded an author; moved notes go to an admin, or to nobody when no
--    admin profile exists, so moving them can never fail or drop one. The
--    app still sets the author on every note it writes.
alter table public.organization_notes alter column author_id drop not null;

-- 2. Explicit grants, as on organization_notion_links: the admin client
--    page reads through the signed-in connection (RLS: admins only) and
--    every write goes through the service role.
alter table public.organization_notes enable row level security;
revoke all on table public.organization_notes from public, anon, authenticated;
grant select on table public.organization_notes to authenticated;
grant select, insert, update, delete on table public.organization_notes to service_role;

-- 3. Any note written to organizations.notes moves to organization_notes in
--    the same statement. An AFTER trigger, so the organization row exists
--    for the foreign key and RLS has already allowed the write. Security
--    definer, so a direct write by an admin is moved too.
create or replace function public.move_organization_notes()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_author uuid;
  v_at timestamptz;
begin
  if new.notes ~ '[^[:space:]]' then
    select p.id into v_author
    from public.profiles p
    where p.role = 'admin'
    order by (p.id = auth.uid()) desc nulls last, (p.status = 'active') desc, p.created_at, p.id
    limit 1;

    -- The column was only ever filled in when a client was created.
    if tg_op = 'INSERT' then
      v_at := new.created_at;
    elsif old.notes is not null then
      v_at := new.created_at;
    else
      v_at := timezone('utc', now());
    end if;

    insert into public.organization_notes (organization_id, author_id, body, created_at, updated_at)
    values (new.id, v_author, new.notes, v_at, v_at);
  end if;

  update public.organizations set notes = null where id = new.id;
  return null;
end;
$$;

revoke all on function public.move_organization_notes() from public, anon, authenticated;

-- 4. Install the trigger and move existing notes, text kept exactly as
--    stored, in one locked step. Clearing the column leaves each client's
--    updated_at as it was.
do $$
declare
  v_paused boolean := false;
begin
  lock table public.organizations in share row exclusive mode;

  drop trigger if exists organizations_move_notes on public.organizations;
  create trigger organizations_move_notes
    after insert or update on public.organizations
    for each row
    when (new.notes is not null)
    execute function public.move_organization_notes();

  if exists (
    select 1 from pg_trigger
    where tgrelid = 'public.organizations'::regclass
      and tgname = 'set_organizations_updated_at'
      and tgenabled = 'O'
  ) then
    alter table public.organizations disable trigger set_organizations_updated_at;
    v_paused := true;
  end if;

  -- Touching the column fires the trigger, which moves and clears it.
  update public.organizations set notes = notes where notes is not null;

  if v_paused then
    alter table public.organizations enable trigger set_organizations_updated_at;
  end if;
end
$$;

comment on column public.organizations.notes is
  'Retired and always null. Writes move to organization_notes (trigger organizations_move_notes).';

-- Undo (a later migration). This makes the moved notes readable by
-- organization members again, so only do it on purpose. It copies back the
-- earliest note dated at each client's creation and leaves every
-- organization_notes row in place.
--
-- drop trigger if exists organizations_move_notes on public.organizations;
-- drop function if exists public.move_organization_notes();
-- comment on column public.organizations.notes is null;
-- alter table public.organizations disable trigger set_organizations_updated_at;
-- update public.organizations o
-- set notes = (
--   select n.body from public.organization_notes n
--   where n.organization_id = o.id and n.created_at = o.created_at
--   order by n.id
--   limit 1
-- )
-- where exists (
--   select 1 from public.organization_notes n
--   where n.organization_id = o.id and n.created_at = o.created_at
-- );
-- alter table public.organizations enable trigger set_organizations_updated_at;
-- update public.organization_notes
-- set author_id = (select id from public.profiles where role = 'admin' order by created_at, id limit 1)
-- where author_id is null;
-- alter table public.organization_notes alter column author_id set not null;
-- grant all on table public.organization_notes to anon, authenticated;
