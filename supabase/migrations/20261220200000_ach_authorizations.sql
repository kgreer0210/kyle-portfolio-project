-- ACH authorizations (docs/domain/bank-documents.md).
--
-- One record per client bank account keeps its two files together: the
-- signed form (signed outside the site, uploaded by Kyle) and the Bank
-- document (from the client's Upload link, or uploaded by Kyle).
--
-- 1. ach_authorizations: the record and its one Revocation date, which now
--    covers both files. A record that never held a file can be removed
--    (removed_at); one that did stays as the retention record.
-- 2. bank_documents holds both kinds of file, at most one kept file of each
--    kind per ACH authorization.
-- 3. bank_upload_links belong to an ACH authorization. Still one open link
--    per client.
-- 4. bank_admin_uploads: Kyle's own uploads, so the daily sweep can remove
--    what an unfinished one left.
-- 5. Functions for the server only. Each that could meet another locks the
--    client's row first, then the link or upload, so they never deadlock.
--
-- Existing data: each kept Bank document, and each link still open, gets
-- its own ACH authorization. A Bank document deleted before this has none
-- and isn't shown; its row stays.

create table if not exists public.ach_authorizations (
  id uuid primary key default gen_random_uuid(),
  -- restrict: a client is never deleted out from under the retention record.
  organization_id uuid not null references public.organizations (id) on delete restrict,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  revocation_date date,
  removed_at timestamptz,
  removed_by uuid references public.profiles (id) on delete set null
);

create index if not exists ach_authorizations_organization_id_idx
  on public.ach_authorizations (organization_id, created_at desc);

alter table public.bank_documents
  add column if not exists authorization_id uuid references public.ach_authorizations (id) on delete restrict,
  add column if not exists kind text not null default 'bank_document'
    check (kind in ('bank_document', 'signed_form')),
  -- Kyle, when he uploaded the file himself; null when a client sent it.
  add column if not exists uploaded_by uuid references public.profiles (id) on delete set null;

alter table public.bank_upload_links
  add column if not exists authorization_id uuid references public.ach_authorizations (id) on delete restrict;

-- Existing rows.
do $$
declare
  r record;
  v_authorization uuid;
begin
  for r in
    select id, organization_id, uploaded_at, revocation_date from public.bank_documents
    where deleted_at is null and authorization_id is null
    order by uploaded_at
  loop
    insert into public.ach_authorizations (organization_id, created_at, revocation_date)
    values (r.organization_id, r.uploaded_at, r.revocation_date)
    returning id into v_authorization;
    update public.bank_documents set authorization_id = v_authorization where id = r.id;
    update public.bank_upload_links set authorization_id = v_authorization where bank_document_id = r.id;
  end loop;

  -- A link nothing can finish on any more needs no ACH authorization.
  update public.bank_upload_links set cancelled_at = now()
  where used_at is null and cancelled_at is null and authorization_id is null
    and expires_at <= now() - interval '2 hours';

  for r in
    select id, organization_id, created_by, created_at from public.bank_upload_links
    where used_at is null and cancelled_at is null and authorization_id is null
  loop
    insert into public.ach_authorizations (organization_id, created_by, created_at)
    values (r.organization_id, r.created_by, r.created_at)
    returning id into v_authorization;
    update public.bank_upload_links set authorization_id = v_authorization where id = r.id;
  end loop;
end $$;

-- A kept file, and an open link, always belong to an ACH authorization.
alter table public.bank_documents drop constraint if exists bank_documents_kept_has_authorization;
alter table public.bank_documents add constraint bank_documents_kept_has_authorization
  check (authorization_id is not null or deleted_at is not null);
alter table public.bank_upload_links drop constraint if exists bank_upload_links_open_has_authorization;
alter table public.bank_upload_links add constraint bank_upload_links_open_has_authorization
  check (authorization_id is not null or used_at is not null or cancelled_at is not null);

create unique index if not exists bank_documents_one_kept_per_slot
  on public.bank_documents (authorization_id, kind)
  where deleted_at is null;
create index if not exists bank_upload_links_authorization_id_idx
  on public.bank_upload_links (authorization_id);

comment on column public.bank_documents.revocation_date is
  'Unused since 20261220200000: the Revocation date is on ach_authorizations.';

create table if not exists public.bank_admin_uploads (
  id uuid primary key,
  authorization_id uuid not null references public.ach_authorizations (id) on delete restrict,
  kind text not null check (kind in ('bank_document', 'signed_form')),
  created_by uuid references public.profiles (id) on delete set null,
  started_at timestamptz not null,
  -- staging/<id>/<random>; a checked file is copied to
  -- <organization id>/<id>/<random>, where no upload slot ever points.
  upload_path text not null unique,
  bank_document_id uuid references public.bank_documents (id) on delete set null,
  swept_at timestamptz
);

create index if not exists bank_admin_uploads_unswept_idx
  on public.bank_admin_uploads (started_at) where swept_at is null;

alter table public.ach_authorizations enable row level security;
alter table public.bank_admin_uploads enable row level security;

drop policy if exists "ach_authorizations_admin_select" on public.ach_authorizations;
create policy "ach_authorizations_admin_select"
on public.ach_authorizations for select to authenticated
using (public.is_admin());

revoke all on table public.ach_authorizations from anon, authenticated;
-- No policy and no grant: only the server sees Kyle's unfinished uploads.
revoke all on table public.bank_admin_uploads from anon, authenticated;
grant select on table public.ach_authorizations to authenticated;
grant select (authorization_id) on table public.bank_upload_links to authenticated;
grant select, insert, update, delete on table public.ach_authorizations to service_role;
grant select, insert, update, delete on table public.bank_admin_uploads to service_role;

-- Make an ACH authorization's Upload link, cancelling the client's unused
-- one (on any of their ACH authorizations). Status: 'created',
-- 'not_found' (unknown or removed), or 'slot_filled' (it already has a
-- Bank document).
drop function if exists public.bank_create_upload_link(uuid, text, uuid, timestamptz, timestamptz);
create function public.bank_create_upload_link(
  p_authorization_id uuid,
  p_token_hash text,
  p_created_by uuid,
  p_now timestamptz,
  p_expires_at timestamptz
)
returns table (out_status text, out_replaced_link_ids uuid[])
language plpgsql
set search_path = public
as $$
declare
  v_organization uuid;
  v_replaced uuid[];
begin
  select organization_id into v_organization from public.ach_authorizations where id = p_authorization_id;
  perform 1 from public.organizations where id = v_organization for update;
  if not exists (
    select 1 from public.ach_authorizations where id = p_authorization_id and removed_at is null
  ) then
    return query select 'not_found'::text, '{}'::uuid[];
    return;
  end if;
  if exists (
    select 1 from public.bank_documents
    where authorization_id = p_authorization_id and kind = 'bank_document' and deleted_at is null
  ) then
    return query select 'slot_filled'::text, '{}'::uuid[];
    return;
  end if;

  with cancelled as (
    update public.bank_upload_links
    set cancelled_at = p_now
    where organization_id = v_organization
      and used_at is null
      and cancelled_at is null
    returning id
  )
  select coalesce(array_agg(id), '{}') into v_replaced from cancelled;

  insert into public.bank_upload_links
    (organization_id, authorization_id, token_hash, created_by, created_at, expires_at)
  values (v_organization, p_authorization_id, p_token_hash, p_created_by, p_now, p_expires_at);

  return query select 'created'::text, v_replaced;
end;
$$;

-- Cancel an ACH authorization's unused link. Returns the cancelled link IDs.
drop function if exists public.bank_cancel_upload_link(uuid, timestamptz);
create function public.bank_cancel_upload_link(
  p_authorization_id uuid,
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
    where authorization_id = p_authorization_id
      and used_at is null
      and cancelled_at is null
    returning id
  )
  select coalesce(array_agg(id), '{}') into v_cancelled from cancelled;
  return v_cancelled;
end;
$$;

-- As in 20261218120000, and the document goes in the link's ACH
-- authorization. Filling that slot any other way cancels the link, so an
-- open link's slot is always empty.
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
  perform 1 from public.organizations
  where id = (select organization_id from public.bank_upload_links where id = p_link_id)
  for update;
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

  insert into public.bank_documents
    (organization_id, authorization_id, kind, storage_path, file_type, file_size, uploaded_at)
  values (v_link.organization_id, v_link.authorization_id, 'bank_document',
    p_storage_path, p_file_type, p_file_size, p_now)
  returning id into v_document;

  update public.bank_upload_links
  set used_at = p_now, bank_document_id = v_document
  where id = p_link_id;

  return query select v_document, true;
end;
$$;

-- Remove an ACH authorization started by mistake, cancelling its unused
-- link. Only while it has never held a file, even a deleted one. Status:
-- 'removed', 'not_found', or 'has_files'.
create or replace function public.ach_remove_authorization(
  p_authorization_id uuid,
  p_removed_by uuid,
  p_now timestamptz
)
returns table (out_status text, out_cancelled_link_ids uuid[])
language plpgsql
set search_path = public
as $$
begin
  perform 1 from public.organizations
  where id = (select organization_id from public.ach_authorizations where id = p_authorization_id)
  for update;
  if not exists (
    select 1 from public.ach_authorizations where id = p_authorization_id and removed_at is null
  ) then
    return query select 'not_found'::text, '{}'::uuid[];
    return;
  end if;
  if exists (select 1 from public.bank_documents where authorization_id = p_authorization_id) then
    return query select 'has_files'::text, '{}'::uuid[];
    return;
  end if;

  update public.ach_authorizations
  set removed_at = p_now, removed_by = p_removed_by
  where id = p_authorization_id;
  return query select 'removed'::text, public.bank_cancel_upload_link(p_authorization_id, p_now);
end;
$$;

-- Record that Kyle is starting an upload into an empty slot. Status:
-- 'started', 'not_found', or 'slot_filled'.
create or replace function public.bank_start_admin_upload(
  p_upload_id uuid,
  p_authorization_id uuid,
  p_kind text,
  p_upload_path text,
  p_created_by uuid,
  p_now timestamptz
)
returns text
language plpgsql
set search_path = public
as $$
begin
  if not exists (
    select 1 from public.ach_authorizations where id = p_authorization_id and removed_at is null
  ) then
    return 'not_found';
  end if;
  if exists (
    select 1 from public.bank_documents
    where authorization_id = p_authorization_id and kind = p_kind and deleted_at is null
  ) then
    return 'slot_filled';
  end if;
  insert into public.bank_admin_uploads (id, authorization_id, kind, created_by, started_at, upload_path)
  values (p_upload_id, p_authorization_id, p_kind, p_created_by, p_now, p_upload_path);
  return 'started';
end;
$$;

-- Record the file Kyle uploaded, once. A Bank document he uploads himself
-- cancels the ACH authorization's unused link. No Relay alert is due, so
-- alerted_at is set. Status: 'recorded' (also on a retry), 'slot_filled'
-- (another file got there first), or 'closed' (unknown, swept, past its two
-- hours, or the ACH authorization was removed).
create or replace function public.bank_complete_admin_upload(
  p_upload_id uuid,
  p_storage_path text,
  p_file_type text,
  p_file_size bigint,
  p_now timestamptz
)
returns table (out_status text, out_cancelled_link_ids uuid[])
language plpgsql
set search_path = public
as $$
declare
  v_upload public.bank_admin_uploads%rowtype;
  v_authorization public.ach_authorizations%rowtype;
  v_document uuid;
  v_cancelled uuid[] := '{}';
begin
  select a.* into v_authorization
  from public.ach_authorizations a
  join public.bank_admin_uploads u on u.authorization_id = a.id
  where u.id = p_upload_id;
  perform 1 from public.organizations where id = v_authorization.organization_id for update;
  select * into v_upload from public.bank_admin_uploads where id = p_upload_id for update;

  if v_upload.bank_document_id is not null then
    return query select 'recorded'::text, v_cancelled;
    return;
  end if;
  if v_upload.id is null
     or v_upload.swept_at is not null
     or p_now > v_upload.started_at + interval '2 hours'
     or not exists (
       select 1 from public.ach_authorizations where id = v_upload.authorization_id and removed_at is null
     ) then
    return query select 'closed'::text, v_cancelled;
    return;
  end if;
  if exists (
    select 1 from public.bank_documents
    where authorization_id = v_upload.authorization_id and kind = v_upload.kind and deleted_at is null
  ) then
    return query select 'slot_filled'::text, v_cancelled;
    return;
  end if;

  insert into public.bank_documents (organization_id, authorization_id, kind, storage_path, file_type,
    file_size, uploaded_at, uploaded_by, alerted_at)
  values (v_authorization.organization_id, v_upload.authorization_id, v_upload.kind, p_storage_path,
    p_file_type, p_file_size, p_now, v_upload.created_by, p_now)
  returning id into v_document;
  update public.bank_admin_uploads set bank_document_id = v_document where id = p_upload_id;

  if v_upload.kind = 'bank_document' then
    v_cancelled := public.bank_cancel_upload_link(v_upload.authorization_id, p_now);
  end if;
  return query select 'recorded'::text, v_cancelled;
end;
$$;

-- Claim one of Kyle's uploads for the daily sweep once its slot ran out,
-- so it can't complete afterwards. Returns its kept path, if it has one, or
-- no row if it doesn't qualify.
create or replace function public.bank_claim_admin_upload_sweep(
  p_upload_id uuid,
  p_started_before timestamptz,
  p_now timestamptz
)
returns table (out_document_path text)
language plpgsql
set search_path = public
as $$
declare
  v_document uuid;
begin
  update public.bank_admin_uploads set swept_at = p_now
  where id = p_upload_id and swept_at is null and started_at < p_started_before
  returning bank_document_id into v_document;
  if not found then
    return;
  end if;
  return query select (select storage_path from public.bank_documents where id = v_document);
end;
$$;

revoke all on function public.bank_create_upload_link(uuid, text, uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke all on function public.bank_cancel_upload_link(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.ach_remove_authorization(uuid, uuid, timestamptz)
  from public, anon, authenticated;
revoke all on function public.bank_start_admin_upload(uuid, uuid, text, text, uuid, timestamptz)
  from public, anon, authenticated;
revoke all on function public.bank_complete_admin_upload(uuid, text, text, bigint, timestamptz)
  from public, anon, authenticated;
revoke all on function public.bank_claim_admin_upload_sweep(uuid, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.bank_create_upload_link(uuid, text, uuid, timestamptz, timestamptz)
  to service_role;
grant execute on function public.bank_cancel_upload_link(uuid, timestamptz) to service_role;
grant execute on function public.ach_remove_authorization(uuid, uuid, timestamptz) to service_role;
grant execute on function public.bank_start_admin_upload(uuid, uuid, text, text, uuid, timestamptz)
  to service_role;
grant execute on function public.bank_complete_admin_upload(uuid, text, text, bigint, timestamptz)
  to service_role;
grant execute on function public.bank_claim_admin_upload_sweep(uuid, timestamptz, timestamptz)
  to service_role;
