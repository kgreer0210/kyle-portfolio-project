-- The Client setup welcome text (#170).
--
-- contact_phone_welcome_texts: which saved contact numbers got the welcome
-- text, so it is sent once per newly saved number. Removing a number removes
-- its row, so saving it again counts as new.
--
-- Texting opt-outs are not here: STOP and START are rows in the one consent
-- and opt-out record, public.sms_consents (20261202160000_sms_consents.sql),
-- and the desk asks public.sms_is_opted_out(phone).
--
-- Admin-only data (notes/decisions 4): service role only, like
-- inbound_texts. Clients never read it.

create table if not exists public.contact_phone_welcome_texts (
  phone_e164 text primary key
    references public.contact_phone_numbers (phone_e164) on delete cascade,
  sent_at timestamptz not null default timezone('utc', now())
);

alter table public.contact_phone_welcome_texts enable row level security;

revoke all on table public.contact_phone_welcome_texts from anon, authenticated;
