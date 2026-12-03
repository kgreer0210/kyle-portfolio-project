-- Ticket desk (#165): every Ticket and Ticket message records its Channel
-- (GLOSSARY.md, "Channel"), and every Ticket gets a human-facing number
-- (`#12`) for Relay alerts and reply routing.
--
-- RLS policies are unchanged. Clients may read both columns; neither is
-- admin-only data. Clients may not choose either one: a signed-in (or anon)
-- insert always gets channel 'portal' (a client picking 'logged' would
-- silence every message to them), and the number is assigned by the
-- database on insert and never changes after it.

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
-- path (portal, desk functions, service role). It runs as the owner
-- (security definer, fixed search_path), so no other role needs, or has,
-- any privilege on the sequence.
create sequence if not exists public.tickets_number_seq as bigint
  owned by public.tickets.number;

select setval(
  'public.tickets_number_seq',
  coalesce((select max(number) from public.tickets), 0) + 1,
  false
);

-- Nobody but the owner (through the trigger below) touches the sequence:
-- not clients, and not the service role either (a setval or nextval there
-- could hand out a number that collides later).
revoke all on sequence public.tickets_number_seq from public, anon, authenticated, service_role;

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

-- A Ticket's number never changes after insert, whoever asks: Relay alerts
-- and replies (`#12`) route by it. The trigger rejects any change; on top of
-- that no client or service role has UPDATE on the column. Table-level
-- UPDATE is replaced by column-level UPDATE on every other column, so a
-- column added to tickets later needs its own `grant update (col)` to
-- authenticated and service_role.
create or replace function public.keep_ticket_number()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.number is distinct from old.number then
    raise exception 'tickets.number is assigned on insert and never changes'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.keep_ticket_number() from public, anon, authenticated;

drop trigger if exists tickets_keep_number on public.tickets;
create trigger tickets_keep_number
  before update on public.tickets
  for each row execute function public.keep_ticket_number();

revoke update on table public.tickets from public, anon, authenticated, service_role;

do $$
declare
  v_columns text;
begin
  select string_agg(quote_ident(a.attname), ', ' order by a.attnum)
  into v_columns
  from pg_attribute a
  where a.attrelid = 'public.tickets'::regclass
    and a.attnum > 0
    and not a.attisdropped
    and a.attname <> 'number';
  execute format(
    'grant update (%s) on table public.tickets to authenticated, service_role',
    v_columns
  );
end
$$;

-- Channel is the desk's to choose. A Ticket or message inserted directly by
-- a client connection (anon or authenticated, e.g. through the member
-- insert policies) is always 'portal'; the desk's service-role writes
-- (Text, Email, Logged) keep what they set. Security invoker, so
-- current_user is the role that ran the insert.
create or replace function public.force_client_channel()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated') then
    new.channel := 'portal';
  end if;
  return new;
end;
$$;

revoke all on function public.force_client_channel() from public;
grant execute on function public.force_client_channel() to anon, authenticated, service_role;

drop trigger if exists tickets_force_client_channel on public.tickets;
create trigger tickets_force_client_channel
  before insert on public.tickets
  for each row execute function public.force_client_channel();

drop trigger if exists ticket_messages_force_client_channel on public.ticket_messages;
create trigger ticket_messages_force_client_channel
  before insert on public.ticket_messages
  for each row execute function public.force_client_channel();
