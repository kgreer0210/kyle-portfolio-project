-- Notion sync (#166, ADR-0001): each organization's Notion Client link and
-- each Ticket's Notion task.
--
-- Both are admin-only data, so they live in their own tables rather than as
-- columns on client-readable organizations/tickets rows. Only admins (and
-- the service role, which bypasses RLS) can read or write them; there is no
-- member policy, so clients can never select them.

create table if not exists public.organization_notion_links (
  organization_id uuid primary key references public.organizations (id) on delete cascade,
  -- The link Kyle pasted, and the page ID parsed from it for the Client relation.
  notion_client_url text not null check (char_length(notion_client_url) between 1 and 2000),
  notion_client_page_id text not null check (notion_client_page_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

drop trigger if exists set_organization_notion_links_updated_at on public.organization_notion_links;
create trigger set_organization_notion_links_updated_at
before update on public.organization_notion_links
for each row execute function public.set_updated_at();

alter table public.organization_notion_links enable row level security;

drop policy if exists "organization_notion_links_admin_manage" on public.organization_notion_links;
create policy "organization_notion_links_admin_manage"
on public.organization_notion_links for all to authenticated
using (public.is_admin()) with check (public.is_admin());

-- The admin client page reads the link through the signed-in connection
-- (RLS: admins only). Saves go through the service role.
revoke all on table public.organization_notion_links from anon, authenticated;
grant select on table public.organization_notion_links to authenticated;

create table if not exists public.ticket_notion_tasks (
  ticket_id uuid primary key references public.tickets (id) on delete cascade,
  organization_id uuid not null references public.organizations (id) on delete cascade,
  notion_task_id text not null,
  -- The Status the desk last saw or set in Notion. 'Done' on an unfinished
  -- Ticket means a reopen still has to set the task back to 'To do'.
  notion_status text not null default 'To do' check (notion_status in ('To do', 'Done')),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint ticket_notion_tasks_notion_task_id_key unique (notion_task_id)
);

create index if not exists ticket_notion_tasks_organization_id_idx
  on public.ticket_notion_tasks (organization_id);

drop trigger if exists set_ticket_notion_tasks_updated_at on public.ticket_notion_tasks;
create trigger set_ticket_notion_tasks_updated_at
before update on public.ticket_notion_tasks
for each row execute function public.set_updated_at();

alter table public.ticket_notion_tasks enable row level security;

drop policy if exists "ticket_notion_tasks_admin_manage" on public.ticket_notion_tasks;
create policy "ticket_notion_tasks_admin_manage"
on public.ticket_notion_tasks for all to authenticated
using (public.is_admin()) with check (public.is_admin());

-- Only the service role (the desk) reads or writes task links; no
-- signed-in page reads them.
revoke all on table public.ticket_notion_tasks from anon, authenticated;
