-- Ticket desk (#165): every Ticket and Ticket message records its Channel
-- (GLOSSARY.md, "Channel"), and every Ticket gets a human-facing number
-- (`#12`) for Relay alerts and reply routing.
--
-- Only columns are added: RLS policies and grants on tickets and
-- ticket_messages are unchanged. Clients may read both columns; neither is
-- admin-only data.

do $$
begin
  if not exists (select 1 from pg_type where typname = 'ticket_channel') then
    -- 'text' is reserved for the Business-number work (texts and Logged tickets).
    create type public.ticket_channel as enum ('portal', 'email', 'text');
  end if;
end
$$;

-- Existing Tickets were all opened in the portal.
alter table public.tickets
  add column if not exists channel public.ticket_channel not null default 'portal';

alter table public.ticket_messages
  add column if not exists channel public.ticket_channel not null default 'portal';

-- Replies that arrived by email carry their Message-ID.
update public.ticket_messages
set channel = 'email'
where external_message_id is not null
  and channel = 'portal';

-- Ticket number: existing Tickets are numbered in creation order, then new
-- ones continue from the highest number.
alter table public.tickets add column if not exists number bigint;

with numbered as (
  select id, row_number() over (order by created_at, id) as n
  from public.tickets
)
update public.tickets t
set number = numbered.n
from numbered
where t.id = numbered.id
  and t.number is null;

alter table public.tickets alter column number set not null;

-- New numbers come only from the database. The tickets insert policy lets a
-- signed-in client insert its own Tickets, so a column default (or an
-- identity "by default") would let that client pick a number, collide with
-- the sequence, and break every later Ticket. A BEFORE INSERT trigger
-- overwrites whatever was supplied with the next number instead, on every
-- path (portal, desk functions, service role). It runs as the owner, so
-- clients need no sequence privileges, and they get none.
create sequence if not exists public.tickets_number_seq as bigint
  owned by public.tickets.number;

select setval(
  'public.tickets_number_seq',
  coalesce((select max(number) from public.tickets), 0) + 1,
  false
);

revoke all on sequence public.tickets_number_seq from public, anon, authenticated;

create or replace function public.assign_ticket_number()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.number := nextval('public.tickets_number_seq');
  return new;
end;
$$;

revoke all on function public.assign_ticket_number() from public, anon, authenticated;

drop trigger if exists tickets_assign_number on public.tickets;
create trigger tickets_assign_number
  before insert on public.tickets
  for each row execute function public.assign_ticket_number();

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'tickets_number_key'
  ) then
    alter table public.tickets add constraint tickets_number_key unique (number);
  end if;
end
$$;
