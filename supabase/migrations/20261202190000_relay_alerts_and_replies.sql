-- Relay alerts and Relay replies (#171, ADR-0002).
--
-- 1. relay_alerts logs every Relay alert texted to Kyle's personal phone:
--    the Ticket, the client message it was about (null for a new Ticket),
--    the text sent, when, and the provider (Twilio) message ID. Kyle's text
--    replies are accepted only if they answer an alert from the last 7 days,
--    so this log is also the reply guard.
-- 2. relay_replies logs every text from Kyle's personal phone to the
--    Business number, by provider message ID (so a retried webhook posts
--    once), with what became of it: relayed, split (`#new`) or rejected,
--    and why.
--
-- Both are admin-only data (notes/decisions 4): admins may read them; only
-- the service role (the ticket desk) writes. Clients never see either.

create table if not exists public.relay_alerts (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets (id) on delete cascade,
  message_id uuid references public.ticket_messages (id) on delete set null,
  body text not null,
  sent_at timestamptz not null default timezone('utc', now()),
  provider_message_id text,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists relay_alerts_sent_at_idx
  on public.relay_alerts (sent_at desc);

create index if not exists relay_alerts_ticket_id_sent_at_idx
  on public.relay_alerts (ticket_id, sent_at desc);

create table if not exists public.relay_replies (
  id uuid primary key default gen_random_uuid(),
  provider_message_id text not null,
  body text not null,
  received_at timestamptz not null default timezone('utc', now()),
  -- Null while the desk is still handling it.
  outcome text check (outcome in ('relayed', 'split', 'rejected')),
  reason text check (
    reason in ('no_recent_alert', 'unknown_ticket', 'empty', 'nothing_to_split', 'no_admin_profile')
  ),
  ticket_id uuid references public.tickets (id) on delete set null,
  message_id uuid references public.ticket_messages (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  constraint relay_replies_provider_message_id_key unique (provider_message_id)
);

create index if not exists relay_replies_received_at_idx
  on public.relay_replies (received_at desc);

alter table public.relay_alerts enable row level security;
alter table public.relay_replies enable row level security;

revoke all on table public.relay_alerts from anon, authenticated;
revoke all on table public.relay_replies from anon, authenticated;
grant select on table public.relay_alerts to authenticated;
grant select on table public.relay_replies to authenticated;
-- The desk writes both tables through the service-role client. Grant it
-- explicitly: new tables don't get default grants on every project.
grant select, insert, update, delete on table public.relay_alerts to service_role;
grant select, insert, update, delete on table public.relay_replies to service_role;

drop policy if exists "Admins can read relay alerts" on public.relay_alerts;
create policy "Admins can read relay alerts"
  on public.relay_alerts
  for select
  to authenticated
  using (public.is_admin());

drop policy if exists "Admins can read relay replies" on public.relay_replies;
create policy "Admins can read relay replies"
  on public.relay_replies
  for select
  to authenticated
  using (public.is_admin());
