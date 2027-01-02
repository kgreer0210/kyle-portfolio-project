#!/usr/bin/env bash
# Applies every migration in supabase/migrations/ in order to a throwaway
# Supabase Postgres container, then runs the database tests:
# sms_consents.test.sql, ticket_desk.test.sql, bank_documents.test.sql,
# contact_lead_deliveries.test.sql and chat_digest_deliveries.test.sql. Needs
# Docker; never touches a real project. Usage: supabase/tests/run-ticket-desk-tests.sh
# (If your docker group membership isn't active in this shell, use
#  sg docker -c 'supabase/tests/run-ticket-desk-tests.sh'.)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NAME="ticket-desk-test-$$"
IMAGE="${SUPABASE_POSTGRES_IMAGE:-public.ecr.aws/supabase/postgres:17.6.1.171}"

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test "$IMAGE" >/dev/null
# The image restarts once after its init scripts; wait for a steady server.
ready=0
for _ in $(seq 1 90); do
  if docker exec "$NAME" psql -U postgres -qAtc 'select 1' >/dev/null 2>&1; then
    ready=$((ready + 1))
    [ "$ready" -ge 3 ] && break
  else
    ready=0
  fi
  sleep 1
done
[ "$ready" -ge 3 ] || { echo "Postgres did not start" >&2; exit 1; }

psql_run() { docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }
psql_admin() { docker exec -i "$NAME" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q "$@"; }

# The storage schema's tables come from the storage service, not the
# database image. Stub just what the migrations touch.
psql_admin <<'SQL'
create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  public boolean default false,
  file_size_limit bigint,
  allowed_mime_types text[]
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets (id),
  name text,
  owner uuid,
  metadata jsonb
);
alter table storage.objects enable row level security;
create or replace function storage.foldername(name text) returns text[]
language sql immutable as $$ select string_to_array(name, '/') $$;
alter table storage.buckets owner to postgres;
alter table storage.objects owner to postgres;
SQL

for migration in "$ROOT"/supabase/migrations/*.sql; do
  echo "migrate $(basename "$migration")"
  if ! output="$(psql_run < "$migration" 2>&1)"; then
    echo "$output" >&2
    echo "Migration failed: $migration" >&2
    exit 1
  fi
done

echo "test sms_consents.test.sql"
psql_run < "$ROOT/supabase/tests/sms_consents.test.sql"
echo "test ticket_desk.test.sql"
# race_dsn: a second connection for the concurrency test. dblink makes a
# non-superuser authenticate with a password, and loopback is trust, so it
# connects over the container's own address with this throwaway password.
CONTAINER_IP="$(docker exec "$NAME" hostname -i | awk '{print $1}')"
psql_run -v race_dsn="host=$CONTAINER_IP dbname=postgres user=postgres password=test" \
  < "$ROOT/supabase/tests/ticket_desk.test.sql"
echo "test bank_documents.test.sql"
psql_run -v race_dsn="host=$CONTAINER_IP dbname=postgres user=postgres password=test" \
  < "$ROOT/supabase/tests/bank_documents.test.sql"
echo "test contact_lead_deliveries.test.sql"
psql_run -v race_dsn="host=$CONTAINER_IP dbname=postgres user=postgres password=test" \
  < "$ROOT/supabase/tests/contact_lead_deliveries.test.sql"
echo "test chat_digest_deliveries.test.sql"
psql_run -v race_dsn="host=$CONTAINER_IP dbname=postgres user=postgres password=test" \
  < "$ROOT/supabase/tests/chat_digest_deliveries.test.sql"
echo "All database tests passed."
