-- Delivery state for the notifications Kyle gets about a contact-form Lead.
--
-- One row per Lead, with a separate state for email and Discord, so a retry
-- sends only what has not gone out. Rows are added by /api/contact after this
-- migration; nothing is backfilled, so older Leads never notify again.
--
-- No migration in this repo creates public.contact_leads, so lead_id has no
-- foreign key and is text, which holds a uuid or an integer id. The
-- application reads the Lead itself. A later migration can undo this one by
-- dropping the four functions and the table.

create table public.contact_lead_deliveries (
  id uuid primary key default gen_random_uuid(),
  lead_id text not null unique check (char_length(lead_id) between 1 and 128),
  status text not null default 'pending'
    check (status in ('pending', 'done', 'exhausted')),
  -- Also the claim token: every write below must name the current attempt.
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  lease_expires_at timestamptz,
  -- Settled once, before the first send, so every retry sends the same email
  -- under the same Resend idempotency key. Null with qualification_done means
  -- qualification was unavailable.
  qualification_done boolean not null default false,
  qualification jsonb,
  email_status text not null default 'pending'
    check (email_status in ('pending', 'sent', 'failed', 'not_configured')),
  email_error text check (char_length(email_error) <= 64),
  email_sent_at timestamptz,
  discord_status text not null default 'pending'
    check (discord_status in ('pending', 'sent', 'failed', 'not_configured')),
  discord_error text check (char_length(discord_error) <= 64),
  discord_sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index contact_lead_deliveries_due_idx
  on public.contact_lead_deliveries (next_attempt_at)
  where status = 'pending';

-- Service role only: no policy and no grant for browser roles.
alter table public.contact_lead_deliveries enable row level security;
revoke all on table public.contact_lead_deliveries from public, anon, authenticated;
grant select, insert, update on table public.contact_lead_deliveries to service_role;

-- Claims one delivery: p_delivery_id right after the Lead is stored, or the
-- next due one when it is null. Returns no row when nothing is claimable.
-- A delivery whose last allowed attempt died is marked exhausted here.
create function public.claim_contact_lead_delivery(
  p_delivery_id uuid,
  p_max_attempts integer,
  p_lease_seconds integer,
  p_now timestamptz
)
returns setof public.contact_lead_deliveries
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_max_attempts is null or p_max_attempts < 1
     or p_lease_seconds is null or p_lease_seconds < 1 or p_now is null then
    raise exception 'invalid claim arguments';
  end if;

  update public.contact_lead_deliveries d
  set status = case
        when d.email_status in ('sent', 'not_configured')
         and d.discord_status in ('sent', 'not_configured') then 'done'
        else 'exhausted'
      end,
      lease_expires_at = null,
      updated_at = p_now
  where d.id in (
    select e.id from public.contact_lead_deliveries e
    where e.status = 'pending'
      and e.attempts >= p_max_attempts
      and (e.lease_expires_at is null or e.lease_expires_at <= p_now)
    for update skip locked
  );

  return query
  update public.contact_lead_deliveries d
  set attempts = d.attempts + 1,
      lease_expires_at = p_now + make_interval(secs => p_lease_seconds),
      updated_at = p_now
  where d.id = (
    select c.id from public.contact_lead_deliveries c
    where c.status = 'pending'
      and c.attempts < p_max_attempts
      and (c.lease_expires_at is null or c.lease_expires_at <= p_now)
      and case
        when p_delivery_id is null then c.next_attempt_at <= p_now
        else c.id = p_delivery_id
      end
    order by c.next_attempt_at, c.id
    limit 1
    for update skip locked
  )
  returning d.*;
end;
$$;

-- Settles the qualification once. False when the claim was lost.
create function public.save_contact_lead_qualification(
  p_delivery_id uuid,
  p_attempt integer,
  p_qualification jsonb,
  p_now timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  update public.contact_lead_deliveries d
  set qualification_done = true,
      qualification = nullif(p_qualification, 'null'::jsonb),
      updated_at = p_now
  where d.id = p_delivery_id
    and d.attempts = p_attempt
    and d.status = 'pending'
    and d.lease_expires_at is not null
    and not d.qualification_done;
  return found;
end;
$$;

-- Records one channel's result. A channel already sent or not configured is
-- final. False when the claim was lost or the channel was already final.
create function public.record_contact_lead_channel(
  p_delivery_id uuid,
  p_attempt integer,
  p_channel text,
  p_status text,
  p_error text,
  p_now timestamptz
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_sent_at timestamptz := case when p_status = 'sent' then p_now end;
begin
  if p_status is null or p_status not in ('sent', 'failed', 'not_configured') then
    raise exception 'invalid channel status';
  end if;
  if p_channel is null or p_channel not in ('email', 'discord') then
    raise exception 'invalid channel';
  end if;

  if p_channel = 'email' then
    update public.contact_lead_deliveries d
    set email_status = p_status, email_error = left(p_error, 64),
        email_sent_at = v_sent_at, updated_at = p_now
    where d.id = p_delivery_id and d.attempts = p_attempt
      and d.status = 'pending' and d.lease_expires_at is not null
      and d.email_status in ('pending', 'failed');
  else
    update public.contact_lead_deliveries d
    set discord_status = p_status, discord_error = left(p_error, 64),
        discord_sent_at = v_sent_at, updated_at = p_now
    where d.id = p_delivery_id and d.attempts = p_attempt
      and d.status = 'pending' and d.lease_expires_at is not null
      and d.discord_status in ('pending', 'failed');
  end if;
  return found;
end;
$$;

-- Releases the claim and returns the new status: done when both channels are
-- final, exhausted at the attempt cap, otherwise pending for a later retry.
-- Null when the claim was lost.
create function public.finish_contact_lead_delivery(
  p_delivery_id uuid,
  p_attempt integer,
  p_max_attempts integer,
  p_retry_seconds integer,
  p_now timestamptz
)
returns text
language sql
security invoker
set search_path = ''
as $$
  update public.contact_lead_deliveries d
  set status = case
        when d.email_status in ('sent', 'not_configured')
         and d.discord_status in ('sent', 'not_configured') then 'done'
        when d.attempts >= p_max_attempts then 'exhausted'
        else 'pending'
      end,
      lease_expires_at = null,
      next_attempt_at = p_now + make_interval(secs => p_retry_seconds),
      updated_at = p_now
  where d.id = p_delivery_id
    and d.attempts = p_attempt
    and d.status = 'pending'
    and d.lease_expires_at is not null
  returning d.status;
$$;

revoke all on function public.claim_contact_lead_delivery(uuid, integer, integer, timestamptz)
  from public, anon, authenticated;
revoke all on function public.save_contact_lead_qualification(uuid, integer, jsonb, timestamptz)
  from public, anon, authenticated;
revoke all on function public.record_contact_lead_channel(uuid, integer, text, text, text, timestamptz)
  from public, anon, authenticated;
revoke all on function public.finish_contact_lead_delivery(uuid, integer, integer, integer, timestamptz)
  from public, anon, authenticated;

grant execute on function public.claim_contact_lead_delivery(uuid, integer, integer, timestamptz)
  to service_role;
grant execute on function public.save_contact_lead_qualification(uuid, integer, jsonb, timestamptz)
  to service_role;
grant execute on function public.record_contact_lead_channel(uuid, integer, text, text, text, timestamptz)
  to service_role;
grant execute on function public.finish_contact_lead_delivery(uuid, integer, integer, integer, timestamptz)
  to service_role;
