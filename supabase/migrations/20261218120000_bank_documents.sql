-- Bank documents and Upload links (docs/domain/bank-documents.md).
--
-- A client sends Kyle one voided check or direct deposit form through a
-- one-use Upload link, without signing in. Robins Financial Credit Union
-- requires the document to be kept two years past its Revocation date.
--
-- 1. bank_documents: one row per file received. No account or routing
--    number, and never the client's own file name (it may hold one). A
--    deleted document keeps its row (deleted_at) as the retention record.
-- 2. bank_upload_links: only a SHA-256 hash of each link's secret. At most
--    one open (unused, uncancelled) link per client.
-- 3. A private bank-documents bucket with no storage policies: only the
--    service role (the server) reads or writes it.
-- 4. Functions the server calls (service role only) so each step is one
--    transaction under the link's lock.
-- 5. relay_alerts can be about a Bank document.

create table if not exists public.bank_documents (
  id uuid primary key default gen_random_uuid(),
  -- restrict: a client with Bank documents is never deleted out from
  -- under the retention record.
  organization_id uuid not null references public.organizations (id) on delete restrict,
  storage_path text not null unique,
  file_type text not null check (file_type in ('pdf', 'jpg', 'png')),
  file_size bigint not null check (file_size > 0 and file_size <= 10485760),
  uploaded_at timestamptz not null default timezone('utc', now()),
  revocation_date date,
  deleted_at timestamptz,
  deleted_by uuid references public.profiles (id) on delete set null,
  -- When Kyle's Relay alert went out (or wasn't due). Null: the next
  -- finish or the daily sweep retries it.
  alerted_at timestamptz
);

create index if not exists bank_documents_organization_id_uploaded_at_idx
  on public.bank_documents (organization_id, uploaded_at desc);

create table if not exists public.bank_upload_links (
  id uuid primary key default gen_random_uuid(),
  -- restrict: the daily sweep needs every link to find files a late upload
  -- may still leave, so a client with links is never deleted out from
  -- under them.
  organization_id uuid not null references public.organizations (id) on delete restrict,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  expires_at timestamptz not null,
  cancelled_at timestamptz,
  used_at timestamptz,
  -- The latest time the server handed out an upload slot; the upload may
  -- finish within two hours of it (Supabase's signed upload URL lifetime).
  upload_started_at timestamptz,
  -- The latest attempt's own staging path (staging/<link id>/<random>).
  -- A checked file is copied to <organization id>/<link id>/<random>,
  -- where no upload slot ever points; only the latest attempt's copy can
  -- be recorded.
  upload_path text,
  -- When the daily sweep removed any file left by this unfinished link.
  swept_at timestamptz,
  bank_document_id uuid references public.bank_documents (id) on delete set null
);

create index if not exists bank_upload_links_unswept_idx
  on public.bank_upload_links (upload_started_at)
  where swept_at is null and upload_started_at is not null;

create unique index if not exists bank_upload_links_one_open_per_client
  on public.bank_upload_links (organization_id)
  where used_at is null and cancelled_at is null;

alter table public.bank_documents enable row level security;
alter table public.bank_upload_links enable row level security;

drop policy if exists "bank_documents_admin_select" on public.bank_documents;
create policy "bank_documents_admin_select"
on public.bank_documents for select to authenticated
using (public.is_admin());

drop policy if exists "bank_upload_links_admin_select" on public.bank_upload_links;
create policy "bank_upload_links_admin_select"
on public.bank_upload_links for select to authenticated
using (public.is_admin());

revoke all on table public.bank_documents from anon, authenticated;
revoke all on table public.bank_upload_links from anon, authenticated;
grant select on table public.bank_documents to authenticated;
-- Never token_hash: the admin sees a link's state, not its secret.
grant select (id, organization_id, created_by, created_at, expires_at, cancelled_at, used_at,
  upload_started_at, swept_at, bank_document_id)
  on table public.bank_upload_links to authenticated;
grant select, insert, update, delete on table public.bank_documents to service_role;
grant select, insert, update, delete on table public.bank_upload_links to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('bank-documents', 'bank-documents', false, 10485760,
  array['application/pdf', 'image/jpeg', 'image/png'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Make a client's Upload link, cancelling their unused one. Returns no row
-- for an unknown client. The client's row lock serializes two creates.
create or replace function public.bank_create_upload_link(
  p_organization_id uuid,
  p_token_hash text,
  p_created_by uuid,
  p_now timestamptz,
  p_expires_at timestamptz
)
returns table (out_link_id uuid, out_replaced_link_ids uuid[])
language plpgsql
set search_path = public
as $$
declare
  v_replaced uuid[];
  v_link uuid;
begin
  perform 1 from public.organizations where id = p_organization_id for update;
  if not found then
    return;
  end if;

  with cancelled as (
    update public.bank_upload_links
    set cancelled_at = p_now
    where organization_id = p_organization_id
      and used_at is null
      and cancelled_at is null
    returning id
  )
  select coalesce(array_agg(id), '{}') into v_replaced from cancelled;

  insert into public.bank_upload_links (organization_id, token_hash, created_by, created_at, expires_at)
  values (p_organization_id, p_token_hash, p_created_by, p_now, p_expires_at)
  returning id into v_link;

  return query select v_link, v_replaced;
end;
$$;

-- Cancel a client's unused link. Returns the cancelled link IDs.
create or replace function public.bank_cancel_upload_link(
  p_organization_id uuid,
  p_now timestamptz
)
returns uuid[]
language plpgsql
set search_path = public
as $$
declare
  v_cancelled uuid[];
begin
  with cancelled as (
    update public.bank_upload_links
    set cancelled_at = p_now
    where organization_id = p_organization_id
      and used_at is null
      and cancelled_at is null
    returning id
  )
  select coalesce(array_agg(id), '{}') into v_cancelled from cancelled;
  return v_cancelled;
end;
$$;

-- Hand out an upload slot on an open, unexpired link, recording the
-- attempt's own path. False otherwise.
create or replace function public.bank_start_upload(
  p_link_id uuid,
  p_now timestamptz,
  p_upload_path text
)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  update public.bank_upload_links
  set upload_started_at = p_now, upload_path = p_upload_path
  where id = p_link_id
    and used_at is null
    and cancelled_at is null
    and expires_at > p_now;
  return found;
end;
$$;

-- Record the file a link received and close the link, once. A retry on a
-- used link returns its document with out_created false. Returns no row
-- for a cancelled or swept link, one never started, one past both its
-- expiry and its upload's two hours, or when p_upload_path is no longer
-- the link's latest attempt.
create or replace function public.bank_complete_upload(
  p_link_id uuid,
  p_upload_path text,
  p_storage_path text,
  p_file_type text,
  p_file_size bigint,
  p_now timestamptz
)
returns table (out_document_id uuid, out_created boolean)
language plpgsql
set search_path = public
as $$
declare
  v_link public.bank_upload_links%rowtype;
  v_document uuid;
begin
  select * into v_link from public.bank_upload_links where id = p_link_id for update;
  if not found then
    return;
  end if;

  if v_link.used_at is not null then
    return query select v_link.bank_document_id, false;
    return;
  end if;

  if v_link.cancelled_at is not null
     or v_link.swept_at is not null
     or v_link.upload_path is distinct from p_upload_path
     or v_link.upload_started_at is null
     or p_now > greatest(v_link.expires_at, v_link.upload_started_at + interval '2 hours') then
    return;
  end if;

  insert into public.bank_documents (organization_id, storage_path, file_type, file_size, uploaded_at)
  values (v_link.organization_id, p_storage_path, p_file_type, p_file_size, p_now)
  returning id into v_document;

  update public.bank_upload_links
  set used_at = p_now, bank_document_id = v_document
  where id = p_link_id;

  return query select v_document, true;
end;
$$;

-- Claim a listed link for the daily sweep under its lock: re-check that
-- no upload can finish on it any more and mark it swept, so none can
-- complete afterwards. Returns whether it was used and its document's
-- kept path (which the sweep must keep), or no row if it doesn't qualify.
create or replace function public.bank_claim_upload_sweep(
  p_link_id uuid,
  p_started_before timestamptz,
  p_now timestamptz
)
returns table (out_used boolean, out_document_path text)
language plpgsql
set search_path = public
as $$
declare
  v_link public.bank_upload_links%rowtype;
begin
  select * into v_link from public.bank_upload_links where id = p_link_id for update;
  if not found
     or v_link.swept_at is not null
     or v_link.upload_started_at is null
     or v_link.upload_started_at >= p_started_before
     or not (v_link.used_at is not null or v_link.cancelled_at is not null or v_link.expires_at <= p_now) then
    return;
  end if;

  update public.bank_upload_links set swept_at = p_now where id = p_link_id;

  return query
    select v_link.used_at is not null,
      (select storage_path from public.bank_documents where id = v_link.bank_document_id);
end;
$$;

revoke all on function public.bank_create_upload_link(uuid, text, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke all on function public.bank_cancel_upload_link(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.bank_start_upload(uuid, timestamptz, text) from public, anon, authenticated;
revoke all on function public.bank_claim_upload_sweep(uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke all on function public.bank_complete_upload(uuid, text, text, text, bigint, timestamptz)
  from public, anon, authenticated;
grant execute on function public.bank_create_upload_link(uuid, text, uuid, timestamptz, timestamptz)
  to service_role;
grant execute on function public.bank_cancel_upload_link(uuid, timestamptz) to service_role;
grant execute on function public.bank_start_upload(uuid, timestamptz, text) to service_role;
grant execute on function public.bank_claim_upload_sweep(uuid, timestamptz, timestamptz) to service_role;
grant execute on function public.bank_complete_upload(uuid, text, text, text, bigint, timestamptz)
  to service_role;

-- A Relay alert about a Bank document has no Ticket.
alter table public.relay_alerts
  add column if not exists bank_document_id uuid
    references public.bank_documents (id) on delete cascade;
alter table public.relay_alerts drop constraint if exists relay_alerts_subject_check;
alter table public.relay_alerts
  add constraint relay_alerts_subject_check
    check (num_nonnulls(ticket_id, unmatched_text_id, conversation_message_id, bank_document_id) = 1);
