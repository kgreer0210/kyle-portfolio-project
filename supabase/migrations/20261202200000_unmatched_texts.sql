-- Unmatched texts (#172, GLOSSARY.md "Unmatched text").
--
-- 1. unmatched_texts records each text to the Business number from a number
--    not saved to any client: sender number, body, when it arrived, its
--    Twilio MessageSid, and its outcome (pending, assigned or ignored). It is
--    not a Ticket until Kyle assigns it to a client, which saves the number
--    to a contact and opens a Text Ticket (organization_id and ticket_id).
-- 2. relay_alerts can now be an "[unknown]" alert about an Unmatched text
--    instead of a Ticket: exactly one of ticket_id and unmatched_text_id.
-- 3. relay_replies can record IGNORE ("ignored") and the Unmatched text a
--    reply answered, plus two new rejection reasons.
--
-- Admin-only data (notes/decisions 4): admins may read unmatched_texts; only
-- the service role (the ticket desk) writes. Clients never see it.

create table if not exists public.unmatched_texts (
  id uuid primary key default gen_random_uuid(),
  provider_message_id text not null,
  from_number text not null check (from_number ~ '^\+[1-9][0-9]{7,14}$'),
  body text not null,
  received_at timestamptz not null default timezone('utc', now()),
  outcome text not null default 'pending'
    check (outcome in ('pending', 'assigned', 'ignored')),
  organization_id uuid references public.organizations (id) on delete set null,
  ticket_id uuid references public.tickets (id) on delete set null,
  resolved_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  constraint unmatched_texts_provider_message_id_key unique (provider_message_id),
  constraint unmatched_texts_resolved_at_check check ((outcome = 'pending') = (resolved_at is null))
);

create index if not exists unmatched_texts_pending_received_at_idx
  on public.unmatched_texts (received_at desc)
  where outcome = 'pending';

create index if not exists unmatched_texts_from_number_pending_idx
  on public.unmatched_texts (from_number, received_at)
  where outcome = 'pending';

alter table public.unmatched_texts enable row level security;

revoke all on table public.unmatched_texts from anon, authenticated;
grant select on table public.unmatched_texts to authenticated;

drop policy if exists "Admins can read unmatched texts" on public.unmatched_texts;
create policy "Admins can read unmatched texts"
  on public.unmatched_texts
  for select
  to authenticated
  using (public.is_admin());

-- "[unknown]" Relay alerts.
alter table public.relay_alerts alter column ticket_id drop not null;
alter table public.relay_alerts
  add column if not exists unmatched_text_id uuid
    references public.unmatched_texts (id) on delete cascade;
alter table public.relay_alerts drop constraint if exists relay_alerts_subject_check;
alter table public.relay_alerts
  add constraint relay_alerts_subject_check check (num_nonnulls(ticket_id, unmatched_text_id) = 1);

-- IGNORE replies and their rejections.
alter table public.relay_replies
  add column if not exists unmatched_text_id uuid
    references public.unmatched_texts (id) on delete set null;
alter table public.relay_replies drop constraint if exists relay_replies_outcome_check;
alter table public.relay_replies
  add constraint relay_replies_outcome_check
    check (outcome in ('relayed', 'split', 'ignored', 'rejected'));
alter table public.relay_replies drop constraint if exists relay_replies_reason_check;
alter table public.relay_replies
  add constraint relay_replies_reason_check check (
    reason in (
      'no_recent_alert',
      'unknown_ticket',
      'empty',
      'nothing_to_split',
      'no_admin_profile',
      'unmatched_text',
      'already_assigned'
    )
  );
