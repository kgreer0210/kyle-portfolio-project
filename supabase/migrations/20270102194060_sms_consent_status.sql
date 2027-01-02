-- A number's SMS consent status (M7).
--
-- public.sms_consent_status(phone) reads the one consent and opt-out record,
-- public.sms_consents, and answers:
--   'opted_out'  when public.sms_is_opted_out(phone): the latest keyword is
--                a STOP. A checked web form never clears it.
--   'opted_in'   otherwise, when any row has consent = true: a checked
--                web_form row or a START-type keyword.
--   'no_consent' otherwise. An unchecked web form changes nothing.
-- The ticket desk sends the welcome text only to 'opted_in' numbers, and the
-- admin client record shows the status per number.
--
-- Service role only, like sms_is_opted_out. Add-only: sms_consents and
-- sms_is_opted_out are unchanged, and code deployed before this migration
-- never calls it. A later migration can undo it with:
-- drop function public.sms_consent_status(text);

create or replace function public.sms_consent_status(p_phone_e164 text)
returns text
language sql
stable
security invoker
set search_path = ''
as $$
  select case
    when public.sms_is_opted_out(p_phone_e164) then 'opted_out'
    when exists (
      select 1
      from public.sms_consents c
      where c.phone_e164 = p_phone_e164
        and c.consent
        and c.method in ('web_form', 'sms_keyword')
    ) then 'opted_in'
    else 'no_consent'
  end;
$$;

revoke all on function public.sms_consent_status(text) from public, anon, authenticated, service_role;
grant execute on function public.sms_consent_status(text) to service_role;
