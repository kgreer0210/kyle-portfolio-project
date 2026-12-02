-- SMS consent and opt-out record for the Business number (A2P 10DLC).
--
-- One append-only table holds every consent event for a mobile number:
--
-- * method = 'web_form': a submission of the public /sms form, whether or not
--   the box was checked. This is the proof of opt-in: name, number, consent
--   flag, the exact checkbox text and its version, when it was submitted, IP,
--   user agent, and page URL.
-- * method = 'sms_keyword': an opt-out or opt-in keyword texted to the
--   Business number (STOP, UNSUBSCRIBE, ... -> consent false; START, ... ->
--   consent true). The ticket desk writes these.
--
-- Rows are never updated or deleted, so the history is the proof.
--
-- "Is this number opted out now?" is public.sms_is_opted_out(phone): take the
-- latest row (by occurred_at) that expresses a choice, meaning any keyword row
-- or a web form row with the box checked. The number is opted out when that
-- row has consent = false. An unchecked web form is "did not opt in", not an
-- opt-out, so it never decides. No deciding row means not opted out.
--
-- Only the server reads and writes this, with the service role. Browser roles
-- get no access.

create table if not exists public.sms_consents (
  id uuid primary key default gen_random_uuid(),
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  -- true: opted in (checked box, START). false: unchecked box or STOP.
  consent boolean not null,
  method text not null check (method in ('web_form', 'sms_keyword')),
  -- When the person acted: the form submission time or the keyword text's
  -- received time.
  occurred_at timestamptz not null,
  -- web_form only.
  name text check (name is null or char_length(btrim(name)) between 1 and 100),
  consent_text text check (consent_text is null or char_length(consent_text) > 0),
  consent_version text check (consent_version is null or char_length(consent_version) > 0),
  ip_address text,
  user_agent text,
  page_url text,
  -- sms_keyword only: the keyword as received, upper-cased (e.g. STOP).
  keyword text check (keyword is null or char_length(keyword) between 1 and 32),
  created_at timestamptz not null default timezone('utc', now()),
  constraint sms_consents_web_form_proof check (
    method <> 'web_form'
    or (name is not null and consent_text is not null and consent_version is not null)
  ),
  constraint sms_consents_keyword_present check (
    method <> 'sms_keyword' or keyword is not null
  )
);

create index if not exists sms_consents_phone_occurred_idx
  on public.sms_consents (phone_e164, occurred_at desc);

alter table public.sms_consents enable row level security;
-- No policies: only the service role reads or writes.
revoke all on table public.sms_consents from public, anon, authenticated;

create or replace function public.sms_is_opted_out(p_phone_e164 text)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(
    (
      select not c.consent
      from public.sms_consents c
      where c.phone_e164 = p_phone_e164
        and (c.method = 'sms_keyword' or c.consent)
      order by c.occurred_at desc, c.created_at desc
      limit 1
    ),
    false
  );
$$;

revoke all on function public.sms_is_opted_out(text) from public, anon, authenticated;
grant execute on function public.sms_is_opted_out(text) to service_role;
