-- Collapse tickets to three Ticket states (GLOSSARY.md, "Ticket state"):
--   new, open, in_progress  -> open
--   waiting_on_client       -> waiting_on_client
--   resolved, closed        -> done
-- The waiting-nudge and auto-resolve automation is gone, so its columns go
-- too. resolved_at/closed_at become a single done_at.
--
-- Only the column type and its columns change: the table keeps its RLS
-- policies and grants (none of them reference status). Indexes on status are
-- rebuilt by the type change.

create type public.ticket_status_v2 as enum ('open', 'waiting_on_client', 'done');

alter table public.tickets alter column status drop default;

alter table public.tickets
  alter column status type public.ticket_status_v2
  using (
    case status::text
      when 'waiting_on_client' then 'waiting_on_client'
      when 'resolved' then 'done'
      when 'closed' then 'done'
      else 'open'
    end
  )::public.ticket_status_v2;

drop type public.ticket_status;
alter type public.ticket_status_v2 rename to ticket_status;

alter table public.tickets alter column status set default 'open';

-- One timestamp for "when it became Done".
alter table public.tickets rename column resolved_at to done_at;

update public.tickets
set done_at = coalesce(done_at, closed_at, updated_at)
where status = 'done';

update public.tickets
set done_at = null
where status <> 'done' and done_at is not null;

alter table public.tickets drop column if exists closed_at;

-- Waiting nudge / auto-resolve state (idx_tickets_waiting_since drops with it).
alter table public.tickets drop column if exists nudged_at;
alter table public.tickets drop column if exists waiting_since;
