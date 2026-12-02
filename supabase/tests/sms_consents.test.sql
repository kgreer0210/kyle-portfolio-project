-- Database tests for supabase/migrations/20261202160000_sms_consents.sql.
--
-- Run against a throwaway Postgres 16 with supabase/tests/run-sms-consents-tests.sh,
-- which creates stub Supabase roles, applies the migration, then runs this
-- file with ON_ERROR_STOP. Any failed assert aborts with a non-zero exit.
-- Never run this against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null

-- Helpers: insert keyword and web form rows as the service role.
create or replace function pg_temp.kw(p_phone text, p_consent boolean, p_at timestamptz)
returns void language sql as $$
  insert into public.sms_consents (phone_e164, consent, method, occurred_at, keyword)
  values (p_phone, p_consent, 'sms_keyword', p_at, case when p_consent then 'START' else 'STOP' end);
$$;

create or replace function pg_temp.form(p_phone text, p_consent boolean, p_at timestamptz)
returns void language sql as $$
  insert into public.sms_consents
    (phone_e164, consent, method, occurred_at, name, consent_text, consent_version, page_url)
  values (p_phone, p_consent, 'web_form', p_at, 'Test Person', 'consent text', 'v-test',
          'https://www.kygrsolutions.com/sms');
$$;

grant execute on all functions in schema pg_temp to service_role;

set role service_role;

-- No events -> not opted out.
do $$ begin
  assert public.sms_is_opted_out('+14785550100') = false, 'no events: expected not opted out';
end $$;

-- STOP -> checked web form -> still opted out.
select pg_temp.kw('+14785550101', false, '2026-12-01 10:00Z');
select pg_temp.form('+14785550101', true, '2026-12-01 11:00Z');
do $$ begin
  assert public.sms_is_opted_out('+14785550101') = true, 'STOP then checked form: expected opted out';
end $$;

-- STOP -> START -> opted in (not opted out).
select pg_temp.kw('+14785550102', false, '2026-12-01 10:00Z');
select pg_temp.kw('+14785550102', true, '2026-12-01 11:00Z');
do $$ begin
  assert public.sms_is_opted_out('+14785550102') = false, 'STOP then START: expected not opted out';
end $$;

-- STOP -> unchecked form -> opted out.
select pg_temp.kw('+14785550103', false, '2026-12-01 10:00Z');
select pg_temp.form('+14785550103', false, '2026-12-01 11:00Z');
do $$ begin
  assert public.sms_is_opted_out('+14785550103') = true, 'STOP then unchecked form: expected opted out';
end $$;

-- Tied timestamps -> STOP wins, in either insert order.
select pg_temp.kw('+14785550104', true, '2026-12-01 10:00Z');
select pg_temp.kw('+14785550104', false, '2026-12-01 10:00Z');
select pg_temp.kw('+14785550105', false, '2026-12-01 10:00Z');
select pg_temp.kw('+14785550105', true, '2026-12-01 10:00Z');
do $$ begin
  assert public.sms_is_opted_out('+14785550104') = true, 'tie (START inserted first): expected STOP to win';
  assert public.sms_is_opted_out('+14785550105') = true, 'tie (STOP inserted first): expected STOP to win';
end $$;

-- An unchecked form alone, or a checked form alone, never opts out.
select pg_temp.form('+14785550106', false, '2026-12-01 10:00Z');
select pg_temp.form('+14785550107', true, '2026-12-01 10:00Z');
do $$ begin
  assert public.sms_is_opted_out('+14785550106') = false, 'unchecked form alone: expected not opted out';
  assert public.sms_is_opted_out('+14785550107') = false, 'checked form alone: expected not opted out';
end $$;

-- START -> later STOP -> opted out; a later START clears it again.
select pg_temp.kw('+14785550108', true, '2026-12-01 09:00Z');
select pg_temp.kw('+14785550108', false, '2026-12-01 10:00Z');
do $$ begin
  assert public.sms_is_opted_out('+14785550108') = true, 'START then STOP: expected opted out';
end $$;
select pg_temp.form('+14785550108', true, '2026-12-01 11:00Z');
select pg_temp.kw('+14785550108', true, '2026-12-01 12:00Z');
do $$ begin
  assert public.sms_is_opted_out('+14785550108') = false, 'STOP, form, then START: expected not opted out';
end $$;

-- Append-only, even for the service role.
do $$ begin
  begin
    update public.sms_consents set consent = true;
    raise exception 'service_role update should be denied';
  exception when insufficient_privilege then null;
  end;
  begin
    delete from public.sms_consents;
    raise exception 'service_role delete should be denied';
  exception when insufficient_privilege then null;
  end;
  begin
    truncate public.sms_consents;
    raise exception 'service_role truncate should be denied';
  exception when insufficient_privilege then null;
  end;
end $$;

-- Proof and keyword constraints.
do $$ begin
  begin
    insert into public.sms_consents (phone_e164, consent, method, occurred_at)
    values ('+14785550109', true, 'web_form', now());
    raise exception 'web form row without proof should be rejected';
  exception when check_violation then null;
  end;
  begin
    insert into public.sms_consents (phone_e164, consent, method, occurred_at)
    values ('+14785550109', false, 'sms_keyword', now());
    raise exception 'keyword row without keyword should be rejected';
  exception when check_violation then null;
  end;
  -- A web form row needs a non-blank page URL; null, empty, and blank fail.
  begin
    insert into public.sms_consents
      (phone_e164, consent, method, occurred_at, name, consent_text, consent_version)
    values ('+14785550109', true, 'web_form', now(), 'Test Person', 'consent text', 'v-test');
    raise exception 'web form row without page_url should be rejected';
  exception when check_violation then null;
  end;
  begin
    insert into public.sms_consents
      (phone_e164, consent, method, occurred_at, name, consent_text, consent_version, page_url)
    values ('+14785550109', true, 'web_form', now(), 'Test Person', 'consent text', 'v-test', '');
    raise exception 'web form row with an empty page_url should be rejected';
  exception when check_violation then null;
  end;
  begin
    insert into public.sms_consents
      (phone_e164, consent, method, occurred_at, name, consent_text, consent_version, page_url)
    values ('+14785550109', false, 'web_form', now(), 'Test Person', 'consent text', 'v-test', '   ');
    raise exception 'web form row with a blank page_url should be rejected';
  exception when check_violation then null;
  end;
end $$;

-- Keyword rows may leave page_url null (pg_temp.kw never sets it).
select pg_temp.kw('+14785550129', false, '2026-12-01 10:00Z');
do $$ begin
  assert (select count(*) from public.sms_consents
          where phone_e164 = '+14785550129' and method = 'sms_keyword' and page_url is null) = 1,
    'keyword row without page_url should be accepted';
end $$;

-- Keyword family must agree with consent; HELP and anything else is rejected.
do $$
declare
  bad record;
begin
  for bad in
    select * from (values
      ('STOP', true), ('UNSUBSCRIBE', true), ('OPTOUT', true),
      ('START', false), ('YES', false), ('UNSTOP', false),
      ('HELP', false), ('HELP', true), ('INFO', false),
      ('stop', false), ('PLEASE STOP', false), ('', false)
    ) as t(keyword, consent)
  loop
    begin
      insert into public.sms_consents (phone_e164, consent, method, occurred_at, keyword)
      values ('+14785550110', bad.consent, 'sms_keyword', now(), bad.keyword);
      raise exception 'keyword row (%, consent %) should be rejected', bad.keyword, bad.consent;
    exception when check_violation then null;
    end;
  end loop;

  begin
    insert into public.sms_consents
      (phone_e164, consent, method, occurred_at, name, consent_text, consent_version, page_url, keyword)
    values ('+14785550110', true, 'web_form', now(), 'Test Person', 'consent text', 'v-test',
            'https://www.kygrsolutions.com/sms', 'START');
    raise exception 'web form row with a keyword should be rejected';
  exception when check_violation then null;
  end;
end $$;

-- Every keyword in the ticket desk's lists is accepted with its family's consent.
do $$
declare
  ok record;
begin
  for ok in
    select * from (values
      ('STOP', false), ('STOPALL', false), ('UNSUBSCRIBE', false), ('CANCEL', false),
      ('END', false), ('QUIT', false), ('REVOKE', false), ('OPTOUT', false),
      ('START', true), ('YES', true), ('UNSTOP', true)
    ) as t(keyword, consent)
  loop
    insert into public.sms_consents (phone_e164, consent, method, occurred_at, keyword)
    values ('+14785550111', ok.consent, 'sms_keyword', now(), ok.keyword);
  end loop;
end $$;

reset role;

-- Browser roles get nothing.
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    execute format('set local role %I', r);
    begin
      perform 1 from public.sms_consents limit 1;
      raise exception '% select should be denied', r;
    exception when insufficient_privilege then null;
    end;
    begin
      perform public.sms_is_opted_out('+14785550101');
      raise exception '% execute should be denied', r;
    exception when insufficient_privilege then null;
    end;
    reset role;
  end loop;
end $$;

\echo 'sms_consents database tests passed'
