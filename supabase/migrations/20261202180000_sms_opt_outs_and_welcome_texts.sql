-- Texting opt-outs and the Client setup welcome text (#170).
--
-- 1. sms_opt_outs: numbers that texted STOP (or UNSUBSCRIBE, ...) to the
--    Business number. The ticket desk sends nothing to them until they text
--    START. Kept for any number, saved to a client or not.
-- 2. contact_phone_welcome_texts: which saved contact numbers got the welcome
--    text, so it is sent once per newly saved number. Removing a number
--    removes its row, so saving it again counts as new.
--
-- Both are admin-only data (notes/decisions 4): service role only, like
-- inbound_texts. Clients never read them.

create table if not exists public.sms_opt_outs (
  phone_e164 text primary key check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  opted_out_at timestamptz not null default timezone('utc', now())
);

alter table public.sms_opt_outs enable row level security;

-- No policies: only the service role (the ticket desk) reads or writes.
revoke all on table public.sms_opt_outs from anon, authenticated;

create table if not exists public.contact_phone_welcome_texts (
  phone_e164 text primary key
    references public.contact_phone_numbers (phone_e164) on delete cascade,
  sent_at timestamptz not null default timezone('utc', now())
);

alter table public.contact_phone_welcome_texts enable row level security;

revoke all on table public.contact_phone_welcome_texts from anon, authenticated;
