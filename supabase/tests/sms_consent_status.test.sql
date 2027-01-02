-- Database tests for 20270102194060_sms_consent_status.sql. Run with
-- supabase/tests/run-ticket-desk-tests.sh. Never run this against a real
-- project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null
reset role;

begin;

create function pg_temp.kw(p_phone text, p_keyword text, p_at timestamptz)
returns void language sql as $$
  insert into public.sms_consents (phone_e164, consent, method, occurred_at, keyword)
  values (p_phone, p_keyword in ('START', 'YES', 'UNSTOP'), 'sms_keyword', p_at, p_keyword);
$$;

create function pg_temp.form(p_phone text, p_consent boolean, p_at timestamptz)
returns void language sql as $$
  insert into public.sms_consents
    (phone_e164, consent, method, occurred_at, name, consent_text, consent_version, page_url)
  values (p_phone, p_consent, 'web_form', p_at, 'Test Person', 'consent text', 'v-test',
          'https://www.kygrsolutions.com/sms');
$$;

grant execute on all functions in schema pg_temp to service_role;

-- Service role only.
do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    assert not has_function_privilege(r, 'public.sms_consent_status(text)', 'execute'),
      r || ' cannot read consent status';
  end loop;
  assert has_function_privilege('service_role', 'public.sms_consent_status(text)', 'execute'),
    'service_role can read consent status';
end $$;

set local role service_role;

do $$
declare
  p text := '+14785551960';
  k text;
  n int := 0;
begin
  assert public.sms_consent_status(p) = 'no_consent', 'no rows: no consent';

  perform pg_temp.form('+14785551961', true, '2026-12-01 09:00Z');
  assert public.sms_consent_status(p) = 'no_consent', 'another number''s consent does not count';

  perform pg_temp.form(p, false, '2026-12-01 10:00Z');
  assert public.sms_consent_status(p) = 'no_consent', 'unchecked form: no consent';

  perform pg_temp.form(p, true, '2026-12-01 11:00Z');
  assert public.sms_consent_status(p) = 'opted_in', 'checked form: opted in';

  perform pg_temp.form(p, false, '2026-12-01 12:00Z');
  assert public.sms_consent_status(p) = 'opted_in', 'a later unchecked form changes nothing';

  perform pg_temp.kw(p, 'STOP', '2026-12-01 13:00Z');
  assert public.sms_consent_status(p) = 'opted_out', 'STOP after a checked form: opted out';

  perform pg_temp.form(p, true, '2026-12-01 14:00Z');
  assert public.sms_consent_status(p) = 'opted_out', 'a checked form never clears STOP';

  perform pg_temp.kw(p, 'START', '2026-12-01 15:00Z');
  assert public.sms_consent_status(p) = 'opted_in', 'START clears STOP';

  foreach k in array array['START', 'YES', 'UNSTOP'] loop
    n := n + 1;
    p := '+1478555197' || n;
    perform pg_temp.kw(p, k, '2026-12-01 10:00Z');
    assert public.sms_consent_status(p) = 'opted_in', k || ' alone: opted in';
    perform pg_temp.kw(p, 'STOP', '2026-12-01 10:00Z');
    assert public.sms_consent_status(p) = 'opted_out', 'a tie goes to STOP';
  end loop;
end $$;

reset role;
rollback;

\o
\echo 'sms_consent_status tests passed'
