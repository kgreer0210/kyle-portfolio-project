-- Client texts to the Business number (#169).
--
-- 1. Text Tickets have no client login behind them, so tickets.created_by
--    becomes nullable. Portal Tickets still set it. (Idempotent; Logged
--    tickets need the same change.)
-- 2. inbound_texts records each inbound text's Twilio MessageSid before the
--    desk acts on it, so a retried webhook never opens a Ticket twice. It
--    also remembers which number texted about which Ticket, so Kyle's replies
--    go back as texts to the right person.
--
-- Provider message IDs are admin-only data (notes/decisions 4): this table
-- is service-role only, like notification_deliveries. Clients never read it;
-- the client-visible ticket_messages row holds only the text's body.

alter table public.tickets alter column created_by drop not null;

create table if not exists public.inbound_texts (
  id uuid primary key default gen_random_uuid(),
  provider_message_id text not null,
  from_number text not null check (from_number ~ '^\+[1-9][0-9]{7,14}$'),
  ticket_id uuid references public.tickets (id) on delete set null,
  received_at timestamptz not null default timezone('utc', now()),
  created_at timestamptz not null default timezone('utc', now()),
  constraint inbound_texts_provider_message_id_key unique (provider_message_id)
);

create index if not exists inbound_texts_ticket_id_received_at_idx
  on public.inbound_texts (ticket_id, received_at desc)
  where ticket_id is not null;

alter table public.inbound_texts enable row level security;

-- No policies: only the service role (the ticket desk) reads or writes.
revoke all on table public.inbound_texts from anon, authenticated;
