#!/usr/bin/env bash
# Runs supabase/tests/sms_consents.test.sql against a throwaway Postgres 16
# container with stub Supabase roles. Needs Docker; never touches a real
# project. Usage: supabase/tests/run-sms-consents-tests.sh
# (If your docker group membership isn't active in this shell, use
#  sg docker -c 'supabase/tests/run-sms-consents-tests.sh'.)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NAME="sms-consents-test-$$"

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test postgres:16 >/dev/null
# pg_isready can pass before the init scripts finish; wait for a real query.
ready=0
for _ in $(seq 1 60); do
  if docker exec "$NAME" psql -U postgres -qAtc 'select 1' >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
[ "$ready" = 1 ] || { echo "Postgres did not start" >&2; exit 1; }
sleep 2 # the entrypoint restarts the server once after init

psql_run() { docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }

# Stub Supabase roles. service_role bypasses RLS, like on Supabase.
psql_run <<'SQL'
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
-- Mimic Supabase's default privileges so the migration's revokes are tested.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
SQL

psql_run < "$ROOT/supabase/migrations/20261202160000_sms_consents.sql"
psql_run < "$ROOT/supabase/tests/sms_consents.test.sql"
