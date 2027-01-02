-- Inbound email replies that weren't fully saved (L12).
--
-- inbound_email_alerts: one row per received email (Resend's email ID) that
-- Kyle got a Relay alert about, so a retried or replayed webhook doesn't
-- alert him again. The row is claimed before the send and deleted when the
-- alert definitely failed. It holds no sender address or message content.
--
-- Service role only, like contact_phone_welcome_texts. Add-only: code
-- deployed before this migration never touches the table. A later migration
-- can undo it with: drop table public.inbound_email_alerts;

create table if not exists public.inbound_email_alerts (
  email_id text primary key check (char_length(email_id) between 1 and 200),
  ticket_id uuid not null references public.tickets (id) on delete cascade,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists inbound_email_alerts_ticket_id_idx
  on public.inbound_email_alerts (ticket_id);

alter table public.inbound_email_alerts enable row level security;

-- No policy: no client or admin-session access.
revoke all on table public.inbound_email_alerts from public, anon, authenticated;
grant select, insert, delete on table public.inbound_email_alerts to service_role;
