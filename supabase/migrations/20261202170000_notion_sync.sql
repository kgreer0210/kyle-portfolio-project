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
  -- Non-null while a client's reopen still has to set the task back to
  -- 'To do' in Notion. The reopen writes it in the same transaction as the
  -- Ticket's reopen (desk_post_ticket_reply, desk_append_client_text), so
  -- the Notion poll never reads a reopened Ticket next to the task's old
  -- Done and finishes it again. The value identifies that reopen: the
  -- desk clears it only if it is unchanged, so a newer reopen's marker
  -- survives. While it is set the poll resets the task instead of
  -- completing the Ticket.
  reset_pending uuid,
  -- When the current reset_pending token was claimed by the desk to call
  -- Notion (desk_claim_notion_task_reset); null while unclaimed. Both the
  -- sync and a reopen's follow-up must claim before they reset Notion, so
  -- only the current token's holder resets, never one working from a stale
  -- read after a fresh Done.
  reset_claimed_at timestamptz,
  -- Set when a client reopens the Ticket again while a reset claim is live.
  -- The reopen keeps the holder's token and claim (so nobody else can claim
  -- and race the holder's Notion call); when the holder finishes, the
  -- marker stays pending under a new token (desk_finish_notion_task_reset)
  -- and the task is reset once more.
  reset_requested_again boolean not null default false,
  -- Bumped (by bump_ticket_notion_task_revision) on every write that
  -- changes notion_status or reset_pending: a Done, a reopen's marker, a
  -- reset claim or a finished reset. The desk reads it with the task and a
  -- reset claim applies only to the revision it read, so a poll that
  -- stalled after its read can't reset a task someone else reset (and Kyle
  -- finished again) since.
  task_revision bigint not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint ticket_notion_tasks_notion_task_id_key unique (notion_task_id)
);

-- Keeps task_revision monotonic whatever the writer: it moves on when the
-- marker or the pending reset changes, and nobody can set it directly.
create or replace function public.bump_ticket_notion_task_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.notion_status is distinct from old.notion_status
    or new.reset_pending is distinct from old.reset_pending
    or new.reset_requested_again is distinct from old.reset_requested_again then
    new.task_revision := old.task_revision + 1;
  else
    new.task_revision := old.task_revision;
  end if;
  return new;
end;
$$;

drop trigger if exists bump_ticket_notion_task_revision on public.ticket_notion_tasks;
create trigger bump_ticket_notion_task_revision
before update on public.ticket_notion_tasks
for each row execute function public.bump_ticket_notion_task_revision();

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

-- One Notion task per Ticket, even when Notion's answer is lost. The desk
-- claims the create here right before calling Notion, and deletes the claim
-- only when Notion refused it (nothing was made). A task Notion made whose
-- link (ticket_notion_tasks) failed to save keeps its ID here, so a later
-- run links it instead of creating a second one. A claim with no task ID
-- after a timeout, or from a request that died (older than the 10-minute
-- lease), has an unknown outcome: the desk never creates again, and sets
-- uncertain_at when it tells Kyle to check Notion (once).
create table if not exists public.ticket_notion_task_creates (
  ticket_id uuid primary key references public.tickets (id) on delete cascade,
  attempted_at timestamptz not null default timezone('utc', now()),
  notion_task_id text,
  uncertain_at timestamptz
);

alter table public.ticket_notion_task_creates enable row level security;
-- Service role only: no policy, no client or admin-session access.
revoke all on table public.ticket_notion_task_creates from anon, authenticated;
grant select, insert, update, delete on table public.ticket_notion_task_creates to service_role;

-- A client reopened a Done Ticket: its Notion task must go back to To do.
-- Called inside the reopen's transaction (desk_post_ticket_reply,
-- desk_append_client_text). With no live claim it marks the reset pending
-- under a fresh token. While another request holds a live claim (it may be
-- about to PATCH Notion), the holder's token and claim are kept and
-- reset_requested_again is set: replacing the token would let a second
-- request claim and reset, Kyle finish the work again, the poll close the
-- Ticket, and only then the first holder's stalled PATCH set the finished
-- task back to To do. Kept, nobody else can claim until the holder
-- finishes (then the reset runs again) or its lease runs out.
create or replace function public.desk_mark_notion_task_reset(p_ticket_id uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  update public.ticket_notion_tasks n
  set reset_requested_again = true
  where n.ticket_id = p_ticket_id
    and n.reset_pending is not null
    and n.reset_claimed_at >= now() - interval '10 minutes';
  if found then
    return;
  end if;
  update public.ticket_notion_tasks n
  set reset_pending = gen_random_uuid(),
      reset_claimed_at = null,
      reset_requested_again = false
  where n.ticket_id = p_ticket_id;
end;
$$;

revoke execute on function public.desk_mark_notion_task_reset(uuid) from public, anon, authenticated;
grant execute on function public.desk_mark_notion_task_reset(uuid) to service_role;

-- A portal, email or admin reply on a Ticket, as one transaction: lock the
-- Ticket, save the message, and bump its last activity. With p_reopens (a
-- client's public reply) a Waiting-on-client or Done Ticket reopens to Open
-- (statusAfterReply in src/lib/ticketDesk/rules.ts), decided from the
-- Ticket's state at write time. So a Done set by the Notion sync just
-- before the reply is reopened (and previous_status = 'done' tells the desk
-- to set the Notion task back to To do), and a Done the sync tries after it
-- fails its updated_at fence. Reopening a Done Ticket also marks its
-- Notion task's reset as pending (reset_pending) in the same transaction.
-- A repeated p_external_message_id (an email
-- retry) saves nothing and returns the existing message with duplicate.
-- Returns no row when the Ticket doesn't exist.
create or replace function public.desk_post_ticket_reply(
  p_ticket_id uuid,
  p_author_id uuid,
  p_visibility public.ticket_message_visibility,
  p_channel public.ticket_channel,
  p_body text,
  p_external_message_id text,
  p_at timestamptz,
  p_reopens boolean
)
returns table (message_id uuid, duplicate boolean, previous_status public.ticket_status, reopened boolean)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_organization_id uuid;
  v_status public.ticket_status;
  v_message_id uuid;
  v_reopens boolean;
begin
  select t.organization_id, t.status
  into v_organization_id, v_status
  from public.tickets t
  where t.id = p_ticket_id
  for update;
  if not found then
    return;
  end if;

  insert into public.ticket_messages
    (ticket_id, organization_id, author_id, visibility, channel, body, is_system,
      external_message_id, created_at)
  values
    (p_ticket_id, v_organization_id, p_author_id, p_visibility, p_channel, p_body, false,
      p_external_message_id, p_at)
  on conflict (external_message_id) where external_message_id is not null do nothing
  returning id into v_message_id;

  if v_message_id is null then
    select m.id into v_message_id
    from public.ticket_messages m
    where m.external_message_id = p_external_message_id;
    return query select v_message_id, true, v_status, false;
    return;
  end if;

  v_reopens := p_reopens and v_status in ('waiting_on_client', 'done');
  update public.tickets t
  set last_activity_at = p_at,
      status = case when v_reopens then 'open' else t.status end,
      done_at = case when v_reopens then null else t.done_at end
  where t.id = p_ticket_id;

  -- A Done Ticket reopened: its Notion task must go back to To do. Marked
  -- here, with the reopen, so the poll can't finish the Ticket again from
  -- the task's old Done before the desk resets it.
  if v_reopens and v_status = 'done' then
    perform public.desk_mark_notion_task_reset(p_ticket_id);
  end if;

  return query select v_message_id, false, v_status, v_reopens;
end;
$$;

revoke execute on function public.desk_post_ticket_reply(
  uuid, uuid, public.ticket_message_visibility, public.ticket_channel, text, text, timestamptz, boolean
) from public, anon, authenticated;
grant execute on function public.desk_post_ticket_reply(
  uuid, uuid, public.ticket_message_visibility, public.ticket_channel, text, text, timestamptz, boolean
) to service_role;

-- The Notion sync found a Ticket's task Done: set the Ticket to Done, add
-- its status note, and record the task as Done (ticket_notion_tasks), in one
-- transaction fenced on the Ticket's updated_at as the sync read it. A
-- Ticket that changed since (a client reply, say), or whose task still has
-- a reset pending from a reopen, is left alone: no row.
-- Because the task marker commits with the Done, a client reply that lands
-- after it (while the Done notice is still going out) reopens the Ticket
-- and sets the marker back to 'To do', and nothing from this run can
-- overwrite that. Returns the Ticket's state before the Done.
create or replace function public.desk_complete_ticket_from_notion(
  p_ticket_id uuid,
  p_expected_revision timestamptz,
  p_at timestamptz,
  p_note text
)
returns table (previous_status public.ticket_status)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_status public.ticket_status;
  v_organization_id uuid;
  v_channel public.ticket_channel;
begin
  select t.status, t.organization_id, t.channel
  into v_status, v_organization_id, v_channel
  from public.tickets t
  where t.id = p_ticket_id
    and t.updated_at = p_expected_revision
  for update;
  if not found or v_status = 'done' then
    return;
  end if;
  -- A reopen whose Notion reset hasn't happened yet: the task's Done is
  -- the old one, not Kyle finishing the work again.
  if exists (
    select 1 from public.ticket_notion_tasks n
    where n.ticket_id = p_ticket_id and n.reset_pending is not null
  ) then
    return;
  end if;

  update public.tickets t
  set status = 'done',
      done_at = p_at,
      last_activity_at = p_at
  where t.id = p_ticket_id;

  insert into public.ticket_messages
    (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
  values
    (p_ticket_id, v_organization_id, null, 'public', v_channel, p_note, true, p_at);

  update public.ticket_notion_tasks n
  set notion_status = 'Done'
  where n.ticket_id = p_ticket_id;

  return query select v_status;
end;
$$;

revoke execute on function public.desk_complete_ticket_from_notion(uuid, timestamptz, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.desk_complete_ticket_from_notion(uuid, timestamptz, timestamptz, text)
  to service_role;

-- Claim the right to set a task back to To do in Notion, right before the
-- remote call. p_read_token is the reset_pending value the caller read (null
-- for a task whose marker says Done with no pending reopen) and
-- p_read_revision the task_revision read with it. The claim applies only if
-- the task is still at that revision (so the marker and the pending reset
-- are exactly what the caller saw: nobody reset it, recorded a fresh Done
-- or reopened it since), the marker still holds that value, the Ticket is
-- not Done (a Ticket finished since keeps its task Done), and nobody holds a
-- live claim. It swaps in a new token, which it returns, and stamps the
-- claim. Returns null otherwise. The desk calls Notion only with a token,
-- then clears the marker where reset_pending = token (a newer reopen's
-- marker survives), or on a Notion failure clears reset_claimed_at so the
-- next sync or reopen can retry. A claim older than the lease (longer than
-- any request: the cron route's maxDuration is 300 s) belongs to a request
-- that died, and can be taken over. While any token is set,
-- desk_complete_ticket_from_notion refuses, so no fresh Done can commit
-- between the claim and the reset.
create or replace function public.desk_claim_notion_task_reset(
  p_ticket_id uuid,
  p_read_token uuid,
  p_read_revision bigint
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_token uuid := gen_random_uuid();
begin
  update public.ticket_notion_tasks n
  set reset_pending = v_token,
      reset_claimed_at = now(),
      reset_requested_again = false
  where n.ticket_id = p_ticket_id
    and n.task_revision = p_read_revision
    and (
      (p_read_token is null and n.reset_pending is null and n.notion_status = 'Done')
      or (p_read_token is not null and n.reset_pending = p_read_token)
    )
    and (n.reset_claimed_at is null or n.reset_claimed_at < now() - interval '10 minutes')
    and exists (
      select 1 from public.tickets t
      where t.id = n.ticket_id and t.status <> 'done'
    );
  if not found then
    return null;
  end if;
  return v_token;
end;
$$;

revoke execute on function public.desk_claim_notion_task_reset(uuid, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.desk_claim_notion_task_reset(uuid, uuid, bigint) to service_role;

-- The holder of a reset claim set the task to To do in Notion: finish it.
-- Returns 'finished' (marker cleared, the desk's status is To do), 'again'
-- (a client reopened the Ticket again while the claim was live: the
-- marker stays pending under a new, unclaimed token, so the holder or the
-- next sync resets the task once more), or 'stale' (the token is no longer
-- the task's: its lease ran out and someone else took over).
create or replace function public.desk_finish_notion_task_reset(p_ticket_id uuid, p_token uuid)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_again boolean;
begin
  select n.reset_requested_again into v_again
  from public.ticket_notion_tasks n
  where n.ticket_id = p_ticket_id
    and n.reset_pending = p_token
  for update;
  if not found then
    return 'stale';
  end if;
  if v_again then
    update public.ticket_notion_tasks n
    set notion_status = 'To do',
        reset_pending = gen_random_uuid(),
        reset_claimed_at = null,
        reset_requested_again = false
    where n.ticket_id = p_ticket_id;
    return 'again';
  end if;
  update public.ticket_notion_tasks n
  set notion_status = 'To do',
      reset_pending = null,
      reset_claimed_at = null
  where n.ticket_id = p_ticket_id;
  return 'finished';
end;
$$;

revoke execute on function public.desk_finish_notion_task_reset(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.desk_finish_notion_task_reset(uuid, uuid) to service_role;
