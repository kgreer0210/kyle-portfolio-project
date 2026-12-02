-- Proof of SMS opt-in from the public /sms form (A2P 10DLC).
--
-- One row per submission, whether or not the box was checked, so the record
-- shows exactly what each person agreed to and when. The row keeps the exact
-- checkbox text and its version alongside the submission metadata.
--
-- Only the server writes and reads this table, with the service role. Browser
-- roles get no access.

create table if not exists public.sms_consents (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 100),
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  consent boolean not null,
  consent_text text not null check (char_length(consent_text) > 0),
  consent_version text not null check (char_length(consent_version) > 0),
  submitted_at timestamptz not null,
  ip_address text,
  user_agent text,
  page_url text,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists sms_consents_phone_submitted_idx
  on public.sms_consents (phone_e164, submitted_at desc);

alter table public.sms_consents enable row level security;
revoke all on table public.sms_consents from public, anon, authenticated;
