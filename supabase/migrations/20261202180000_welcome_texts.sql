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

-- A carrier keyword (STOP, START, HELP, ...) texted to the Business number,
-- as one transaction: claim its MessageSid in inbound_texts and, for a
-- STOP-type or START-type keyword, append its sms_keyword row to
-- public.sms_consents (consent false or true). HELP passes a null keyword
-- and records only the claim. Returns false when the MessageSid was already
-- claimed (a retried webhook), so a keyword is recorded once, and an
-- interrupted request leaves nothing behind for the retry to trip over.
-- It takes the number's lock (the one desk_authorize_client_text takes), so
-- a STOP lands wholly before or after an outbound text's authorization.
create or replace function public.desk_record_text_keyword(
  p_provider_message_id text,
  p_from_number text,
  p_received_at timestamptz,
  p_keyword text,
  p_consent boolean
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || p_from_number, 0));

  insert into public.inbound_texts (provider_message_id, from_number, received_at)
  values (p_provider_message_id, p_from_number, p_received_at)
  on conflict (provider_message_id) do nothing;
  if not found then
    return false;
  end if;

  if p_keyword is not null then
    insert into public.sms_consents (phone_e164, consent, method, keyword, occurred_at)
    values (p_from_number, p_consent, 'sms_keyword', p_keyword, p_received_at);
  end if;

  return true;
end;
$$;

revoke execute on function public.desk_record_text_keyword(text, text, timestamptz, text, boolean)
  from public, anon, authenticated;
grant execute on function public.desk_record_text_keyword(text, text, timestamptz, text, boolean)
  to service_role;
