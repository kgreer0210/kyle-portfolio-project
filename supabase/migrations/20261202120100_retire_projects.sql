-- Retire the client Projects feature (ADR-0002). Project work is tracked in
-- Notion instead. Production had no project rows when this was written; the
-- guard below refuses to drop anything if that is no longer true, so no client
-- data is lost silently.
--
-- The migration runs in one transaction. Each retired table (and tickets,
-- for the project link) is locked ACCESS EXCLUSIVE before it is counted, and
-- the locks hold until the drops commit, so no row can be written between
-- the check and the drop.
--
-- Legacy onboarding history (client_onboardings, onboarding_step_responses)
-- is unrelated and stays.
--
-- retell_calls also stays, deliberately (#163): the Retell voice agent is
-- retired, but that table was never created by a migration in this repo, so
-- no migration here drops it.

do $$
declare
  retired_table text;
  row_count bigint;
begin
  if to_regclass('public.tickets') is not null then
    lock table public.tickets in access exclusive mode;
  end if;

  foreach retired_table in array array[
    'projects',
    'project_milestones',
    'project_tasks',
    'project_requests',
    'project_updates',
    'project_sow'
  ] loop
    if to_regclass(format('public.%I', retired_table)) is not null then
      execute format('lock table public.%I in access exclusive mode', retired_table);
      execute format('select count(*) from public.%I', retired_table) into row_count;
      if row_count > 0 then
        raise exception 'Refusing to retire projects: public.% has % row(s)', retired_table, row_count;
      end if;
    end if;
  end loop;

  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public' and table_name = 'tickets' and column_name = 'project_id'
  ) then
    execute 'select count(*) from public.tickets where project_id is not null' into row_count;
    if row_count > 0 then
      raise exception 'Refusing to retire projects: % ticket(s) are linked to a project', row_count;
    end if;
  end if;
end;
$$;

-- The ticket link goes first; its index is dropped with the column.
alter table public.tickets
  drop column if exists project_id;

-- Children before parents. Policies, triggers and indexes go with each table.
drop table if exists public.project_updates;
drop table if exists public.project_sow;
drop table if exists public.project_requests;
drop table if exists public.project_tasks;
drop table if exists public.project_milestones;
drop table if exists public.projects;

-- SOW uploads are no longer accepted. The private bucket is left in place
-- (Supabase blocks deleting storage rows from SQL), but nobody can reach it.
drop policy if exists "sow_documents_admin_manage" on storage.objects;
