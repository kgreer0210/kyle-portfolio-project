-- Delivery outcomes of Kyle's Ticket replies and of Done notices (H4).
--
-- ticket_deliveries: one row per public reply Kyle posted (keyed by
-- message_id) and per Done notice (keyed by the Ticket and the done_at it
-- announces; message_id is its status note when known). It holds no
-- address, number or message content, only which email audiences got it.
-- Messages from before this migration have no row.
--   sending        a retry holds the claim (attempt fences its finish)
--   sent           delivered to the provider for everyone
--   no_recipients  nobody to send to
--   failed         definitely not sent to at least one audience
--   uncertain      a provider call may have gone through
--   cancelled      a Done notice no longer owed
--
-- Admins read it; only the service role writes, through the functions
-- below. Add-only: code deployed before this migration never touches it.
-- A later migration can undo it with:
--   drop function public.desk_record_ticket_delivery(uuid, uuid, text, text, text, text[], timestamptz, timestamptz);
--   drop function public.desk_claim_ticket_delivery(uuid, uuid, uuid, integer, timestamptz);
--   drop function public.desk_finish_ticket_delivery(uuid, integer, text, text, text[], timestamptz);
--   drop function public.desk_list_failed_done_notices(timestamptz, timestamptz, integer, integer);
--   drop table public.ticket_deliveries;

create table if not exists public.ticket_deliveries (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets (id) on delete cascade,
  message_id uuid unique references public.ticket_messages (id) on delete cascade,
  kind text not null check (kind in ('reply', 'done')),
  status text not null
    check (status in ('sending', 'sent', 'no_recipients', 'failed', 'uncertain', 'cancelled')),
  failure text check (failure in ('recipients_lookup', 'email', 'text')),
  emailed_audiences text[] not null default '{}'
    check (emailed_audiences <@ array['portal', 'direct']::text[]),
  attempt integer not null default 1 check (attempt >= 1),
  done_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint ticket_deliveries_key_check check (
    (kind = 'reply' and message_id is not null and done_at is null)
    or (kind = 'done' and done_at is not null)
  )
);

create index if not exists ticket_deliveries_ticket_id_idx
  on public.ticket_deliveries (ticket_id);
create index if not exists ticket_deliveries_failed_done_idx
  on public.ticket_deliveries (created_at)
  where kind = 'done' and status = 'failed';

alter table public.ticket_deliveries enable row level security;

revoke all on table public.ticket_deliveries from public, anon, authenticated;
grant select on table public.ticket_deliveries to authenticated;
grant select, insert, update on table public.ticket_deliveries to service_role;

drop policy if exists "Admins can read ticket deliveries" on public.ticket_deliveries;
create policy "Admins can read ticket deliveries"
  on public.ticket_deliveries
  for select
  to authenticated
  using (public.is_admin());

-- Record the first attempt's outcome. A repeat for the same message writes
-- nothing. A new Done notice cancels the Ticket's earlier failed ones; one
-- recorded after a newer Done's notice is cancelled itself.
create or replace function public.desk_record_ticket_delivery(
  p_ticket_id uuid,
  p_message_id uuid,
  p_kind text,
  p_status text,
  p_failure text,
  p_emailed_audiences text[],
  p_done_at timestamptz,
  p_at timestamptz
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_message_id uuid := p_message_id;
  v_status text := p_status;
begin
  if p_status not in ('sent', 'no_recipients', 'failed', 'uncertain') then
    raise exception 'invalid delivery status' using errcode = '22023';
  end if;
  if v_message_id is not null and not exists (
    select 1 from public.ticket_messages m
    where m.id = v_message_id and m.ticket_id = p_ticket_id and m.visibility = 'public'
      and m.is_system = (p_kind = 'done')
  ) then
    raise exception 'message does not match the delivery' using errcode = '22023';
  end if;

  if p_kind = 'done' then
    -- The Ticket's row first, as every other writer locks it.
    perform 1 from public.tickets t where t.id = p_ticket_id for no key update;
    if v_message_id is null then
      select m.id into v_message_id
      from public.ticket_messages m
      where m.ticket_id = p_ticket_id and m.is_system and m.visibility = 'public'
        and m.created_at = p_done_at
        and not exists (select 1 from public.ticket_deliveries d where d.message_id = m.id)
      limit 1;
    end if;
    if exists (
      select 1 from public.ticket_deliveries d
      where d.ticket_id = p_ticket_id and d.kind = 'done' and d.done_at > p_done_at
    ) then
      if v_status = 'failed' then v_status := 'cancelled'; end if;
    else
      update public.ticket_deliveries d
      set status = 'cancelled', updated_at = p_at
      where d.ticket_id = p_ticket_id and d.kind = 'done' and d.status = 'failed';
    end if;
  end if;

  insert into public.ticket_deliveries
    (ticket_id, message_id, kind, status, failure, emailed_audiences, done_at, created_at, updated_at)
  values
    (p_ticket_id, v_message_id, p_kind, v_status, p_failure, coalesce(p_emailed_audiences, '{}'),
      p_done_at, p_at, p_at)
  on conflict (message_id) do nothing;
end;
$$;

-- Claim one retry, atomically. With p_message_id: Kyle's Try again on a
-- reply that failed or is uncertain (or whose earlier retry died over 10
-- minutes ago). With p_delivery_id: the sweep's retry of a Done notice
-- that definitely failed, under p_max_attempts, while the Ticket is still
-- in that same Done (otherwise the notice is cancelled).
-- out_status: claimed, in_flight, not_retryable or not_found.
create or replace function public.desk_claim_ticket_delivery(
  p_ticket_id uuid,
  p_message_id uuid,
  p_delivery_id uuid,
  p_max_attempts integer,
  p_at timestamptz
)
returns table (
  out_status text,
  out_delivery_id uuid,
  out_attempt integer,
  out_emailed_audiences text[],
  out_body text,
  out_done_at timestamptz
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_ticket_status public.ticket_status;
  v_ticket_done_at timestamptz;
  v_row public.ticket_deliveries%rowtype;
  v_result text;
  v_body text;
begin
  if p_delivery_id is not null then
    select t.status, t.done_at into v_ticket_status, v_ticket_done_at
    from public.tickets t where t.id = p_ticket_id
    for no key update;
    select d.* into v_row from public.ticket_deliveries d
    where d.id = p_delivery_id and d.ticket_id = p_ticket_id and d.kind = 'done'
    for update;
  else
    select d.* into v_row from public.ticket_deliveries d
    where d.message_id = p_message_id and d.ticket_id = p_ticket_id and d.kind = 'reply'
    for update;
  end if;

  if not found then
    v_result := 'not_found';
  elsif v_row.status = 'sending'
    and (v_row.kind = 'done' or v_row.updated_at > p_at - interval '10 minutes') then
    v_result := 'in_flight';
  elsif v_row.kind = 'reply' then
    if v_row.status in ('failed', 'uncertain', 'sending') then
      select m.body into v_body from public.ticket_messages m
      where m.id = v_row.message_id and m.ticket_id = p_ticket_id
        and m.visibility = 'public' and not m.is_system;
      v_result := case when found then 'claimed' else 'not_retryable' end;
    else
      v_result := 'not_retryable';
    end if;
  elsif v_row.status <> 'failed' or v_row.attempt >= p_max_attempts then
    v_result := 'not_retryable';
  elsif v_ticket_status is distinct from 'done' or v_ticket_done_at is distinct from v_row.done_at then
    update public.ticket_deliveries d set status = 'cancelled', updated_at = p_at where d.id = v_row.id;
    v_result := 'not_retryable';
  else
    v_result := 'claimed';
  end if;

  if v_result <> 'claimed' then
    return query select v_result, null::uuid, null::integer, null::text[], null::text, null::timestamptz;
    return;
  end if;

  update public.ticket_deliveries d
  set status = 'sending', attempt = d.attempt + 1, updated_at = p_at
  where d.id = v_row.id
  returning d.* into v_row;
  return query select v_result, v_row.id, v_row.attempt, v_row.emailed_audiences, v_body, v_row.done_at;
end;
$$;

-- Record a claimed retry's outcome. False when the claim is no longer held.
create or replace function public.desk_finish_ticket_delivery(
  p_delivery_id uuid,
  p_attempt integer,
  p_status text,
  p_failure text,
  p_emailed_audiences text[],
  p_at timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_status not in ('sent', 'no_recipients', 'failed', 'uncertain', 'cancelled') then
    raise exception 'invalid delivery status' using errcode = '22023';
  end if;
  update public.ticket_deliveries d
  set status = p_status, failure = p_failure,
      emailed_audiences = coalesce(p_emailed_audiences, '{}'), updated_at = p_at
  where d.id = p_delivery_id and d.attempt = p_attempt and d.status = 'sending';
  return found;
end;
$$;

-- Done notices the sweep may try again, oldest first.
create or replace function public.desk_list_failed_done_notices(
  p_created_after timestamptz,
  p_updated_before timestamptz,
  p_max_attempts integer,
  p_limit integer
)
returns table (out_delivery_id uuid, out_ticket_id uuid)
language sql
stable
security invoker
set search_path = ''
as $$
  select d.id, d.ticket_id
  from public.ticket_deliveries d
  where d.kind = 'done' and d.status = 'failed'
    and d.created_at >= p_created_after
    and d.updated_at <= p_updated_before
    and d.attempt < p_max_attempts
  order by d.created_at, d.id
  limit p_limit;
$$;

revoke execute on function public.desk_record_ticket_delivery(uuid, uuid, text, text, text, text[], timestamptz, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.desk_claim_ticket_delivery(uuid, uuid, uuid, integer, timestamptz)
  from public, anon, authenticated;
revoke execute on function public.desk_finish_ticket_delivery(uuid, integer, text, text, text[], timestamptz)
  from public, anon, authenticated;
revoke execute on function public.desk_list_failed_done_notices(timestamptz, timestamptz, integer, integer)
  from public, anon, authenticated;
grant execute on function public.desk_record_ticket_delivery(uuid, uuid, text, text, text, text[], timestamptz, timestamptz)
  to service_role;
grant execute on function public.desk_claim_ticket_delivery(uuid, uuid, uuid, integer, timestamptz)
  to service_role;
grant execute on function public.desk_finish_ticket_delivery(uuid, integer, text, text, text[], timestamptz)
  to service_role;
grant execute on function public.desk_list_failed_done_notices(timestamptz, timestamptz, integer, integer)
  to service_role;
