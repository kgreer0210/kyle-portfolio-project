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
-- Rows are never updated or deleted, so the history is the proof. Even the
-- service role can only select and insert.
--
-- "Is this number opted out now?" is public.sms_is_opted_out(phone). Only
-- keyword rows decide it: the number is opted out when its latest
-- sms_keyword row is a STOP (consent = false). Once a number has texted STOP,
-- only a later START (sms_keyword, consent = true) clears it; a checked web
-- form never does. A checked web form opts a number in only when there is no
-- outstanding STOP, and an unchecked form never changes anything. No keyword
-- rows means not opted out. Ties on occurred_at go to STOP, then to the later
-- created_at, then to id, so the answer is deterministic.
--
-- Only the server reads and writes this, with the service role. Browser roles
-- get no access. Grants are explicit because new Supabase projects no longer
-- expose new tables to the API roles by default.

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

-- sms_is_opted_out reads only keyword rows.
create index if not exists sms_consents_keyword_phone_occurred_idx
  on public.sms_consents (phone_e164, occurred_at desc)
  where method = 'sms_keyword';

alter table public.sms_consents enable row level security;
-- No policies: only the service role reads or writes, and it bypasses RLS.
-- Append-only: the service role may select and insert, nothing else.
revoke all on table public.sms_consents from public, anon, authenticated, service_role;
grant select, insert on table public.sms_consents to service_role;

create or replace function public.sms_is_opted_out(p_phone_e164 text)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  -- Web form rows never decide: a checked form cannot clear a STOP, and an
  -- unchecked form is "did not opt in", not an opt-out. Ties: STOP
  -- (consent = false sorts first), then the later created_at, then id.
  select coalesce(
    (
      select not c.consent
      from public.sms_consents c
      where c.phone_e164 = p_phone_e164
        and c.method = 'sms_keyword'
      order by c.occurred_at desc, c.consent asc, c.created_at desc, c.id desc
      limit 1
    ),
    false
  );
$$;

revoke all on function public.sms_is_opted_out(text) from public, anon, authenticated, service_role;
grant execute on function public.sms_is_opted_out(text) to service_role;
