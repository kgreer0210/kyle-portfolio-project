-- Relay alerts and Relay replies (#171, ADR-0002).
--
-- 1. relay_alerts logs every Relay alert texted to Kyle's personal phone:
--    the Ticket, the client message it was about (null for a new Ticket),
--    the text sent, when, and the provider (Twilio) message ID. Kyle's text
--    replies are accepted only if they answer an alert from the last 7 days,
--    so this log is also the reply guard.
-- 2. relay_replies logs every text from Kyle's personal phone to the
--    Business number, by provider message ID (so a retried webhook posts
--    once), with what became of it: relayed, split (`#new`) or rejected,
--    and why. A row is written only together with its outcome, never as a
--    bare claim: an interrupted request leaves nothing, so the retry does
--    the work instead of finding a claim with no outcome.
-- 3. Only an alert Twilio accepted can be answered. A row with no
--    provider_message_id (texting off, or the gateway disabled before A2P
--    approval) was never delivered, so reply routing and the 7-day guard
--    ignore it; the indexes below cover only routable alerts.
-- 4. desk_post_relay_reply and desk_split_text insert a Relay reply's
--    relay_replies row (its claim) in one transaction with the message or
--    split it caused, so a retried webhook never posts or splits twice and
--    an interrupted one leaves nothing behind. A rejected or ignored reply
--    is a single insert of its row with that outcome.
--
-- Both are admin-only data (notes/decisions 4): admins may read them; only
-- the service role (the ticket desk) writes. Clients never see either.

create table if not exists public.relay_alerts (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.tickets (id) on delete cascade,
  message_id uuid references public.ticket_messages (id) on delete set null,
  body text not null,
  sent_at timestamptz not null default timezone('utc', now()),
  provider_message_id text,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists relay_alerts_routable_sent_at_idx
  on public.relay_alerts (sent_at desc)
  where provider_message_id is not null;

create index if not exists relay_alerts_routable_ticket_id_sent_at_idx
  on public.relay_alerts (ticket_id, sent_at desc)
  where provider_message_id is not null;

create table if not exists public.relay_replies (
  id uuid primary key default gen_random_uuid(),
  provider_message_id text not null,
  body text not null,
  received_at timestamptz not null default timezone('utc', now()),
  -- Written with the row: there is never a claim without an outcome.
  outcome text not null check (outcome in ('relayed', 'split', 'rejected')),
  reason text check (
    reason in ('no_recent_alert', 'unknown_ticket', 'empty', 'nothing_to_split', 'no_admin_profile')
  ),
  ticket_id uuid references public.tickets (id) on delete set null,
  message_id uuid references public.ticket_messages (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  constraint relay_replies_provider_message_id_key unique (provider_message_id)
);

create index if not exists relay_replies_received_at_idx
  on public.relay_replies (received_at desc);

alter table public.relay_alerts enable row level security;
alter table public.relay_replies enable row level security;

revoke all on table public.relay_alerts from anon, authenticated;
revoke all on table public.relay_replies from anon, authenticated;
grant select on table public.relay_alerts to authenticated;
grant select on table public.relay_replies to authenticated;
-- The desk writes both tables through the service-role client. Grant it
-- explicitly: new tables don't get default grants on every project.
grant select, insert, update, delete on table public.relay_alerts to service_role;
grant select, insert, update, delete on table public.relay_replies to service_role;

drop policy if exists "Admins can read relay alerts" on public.relay_alerts;
create policy "Admins can read relay alerts"
  on public.relay_alerts
  for select
  to authenticated
  using (public.is_admin());

drop policy if exists "Admins can read relay replies" on public.relay_replies;
create policy "Admins can read relay replies"
  on public.relay_replies
  for select
  to authenticated
  using (public.is_admin());

-- Kyle's Relay reply, posted on a Ticket, in one transaction: its
-- relay_replies row (the claim, outcome 'relayed'), his public message, the
-- row's message_id, and the Ticket's last activity. Returns null, writing
-- nothing, when this provider message ID is already recorded (a retried
-- webhook, or a reply already rejected, ignored or split).
create or replace function public.desk_post_relay_reply(
  p_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_ticket_id uuid,
  p_author_id uuid,
  p_body text,
  p_at timestamptz
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_organization_id uuid;
  v_claim_id uuid;
  v_message_id uuid;
begin
  select t.organization_id into v_organization_id
  from public.tickets t
  where t.id = p_ticket_id
  for update;
  if not found then
    raise exception 'ticket not found' using errcode = 'P0002';
  end if;

  insert into public.relay_replies (provider_message_id, body, received_at, outcome, ticket_id)
  values (p_provider_message_id, p_reply_text, p_received_at, 'relayed', p_ticket_id)
  on conflict (provider_message_id) do nothing
  returning id into v_claim_id;
  if v_claim_id is null then
    return null;
  end if;

  insert into public.ticket_messages
    (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
  values
    (p_ticket_id, v_organization_id, p_author_id, 'public', 'text', p_body, false, p_at)
  returning id into v_message_id;

  update public.relay_replies r
  set message_id = v_message_id
  where r.id = v_claim_id;

  update public.tickets t
  set last_activity_at = p_at
  where t.id = p_ticket_id;

  return v_message_id;
end;
$$;

-- `#new`: move one client text that joined p_from_ticket_id (by its direct
-- inbound_texts.message_id link) onto a new Text Ticket, in one
-- transaction with the Relay reply's row (its claim, outcome 'split') and,
-- when Kyle wrote text after `#new` (p_reply_body), his public message on
-- the new Ticket. The text's message and its inbound link move, and the
-- link is marked as the new Ticket's opener (opens_ticket); both Tickets
-- get an internal note. Returns no row, writing nothing, when the Relay
-- reply is already recorded, the text is no longer on that Ticket, or it
-- opened that Ticket, so a retry or another `#new` (on either Ticket)
-- can't split it again.
create or replace function public.desk_split_text(
  p_relay_provider_message_id text,
  p_reply_text text,
  p_received_at timestamptz,
  p_message_id uuid,
  p_from_ticket_id uuid,
  p_title text,
  p_author_id uuid,
  p_reply_body text,
  p_at timestamptz
)
returns table (ticket_id uuid, ticket_number bigint, reply_message_id uuid)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_from_number bigint;
  v_organization_id uuid;
  v_body text;
  v_claim_id uuid;
  v_ticket_id uuid;
  v_ticket_number bigint;
  v_reply_message_id uuid;
begin
  if p_reply_body is not null and p_author_id is null then
    raise exception 'a split reply needs an author' using errcode = '22004';
  end if;

  select t.number into v_from_number
  from public.tickets t
  where t.id = p_from_ticket_id
  for update;
  if not found then
    return;
  end if;

  perform 1
  from public.inbound_texts i
  where i.message_id = p_message_id
    and i.ticket_id = p_from_ticket_id
    and not i.opens_ticket
  for update;
  if not found then
    return;
  end if;

  select m.organization_id, m.body into v_organization_id, v_body
  from public.ticket_messages m
  where m.id = p_message_id
    and m.ticket_id = p_from_ticket_id
  for update;
  if not found then
    return;
  end if;

  -- The claim, last of the checks: nothing is written unless it is new.
  insert into public.relay_replies (provider_message_id, body, received_at, outcome)
  values (p_relay_provider_message_id, p_reply_text, p_received_at, 'split')
  on conflict (provider_message_id) do nothing
  returning id into v_claim_id;
  if v_claim_id is null then
    return;
  end if;

  insert into public.tickets
    (organization_id, created_by, type, channel, status, priority, category, title, description, last_activity_at)
  values
    (v_organization_id, null, 'request', 'text', 'open', 'normal', null, p_title, v_body, p_at)
  returning id, number into v_ticket_id, v_ticket_number;

  update public.ticket_messages m
  set ticket_id = v_ticket_id
  where m.id = p_message_id;

  -- The text now opens the new Ticket, so it can't be split off again.
  update public.inbound_texts i
  set ticket_id = v_ticket_id,
      opens_ticket = true
  where i.message_id = p_message_id;

  insert into public.ticket_messages
    (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
  values
    (p_from_ticket_id, v_organization_id, null, 'internal', 'text',
      format('Split into #%s.', v_ticket_number), true, p_at),
    (v_ticket_id, v_organization_id, null, 'internal', 'text',
      format('Split from #%s.', v_from_number), true, p_at);

  if p_reply_body is not null then
    insert into public.ticket_messages
      (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values
      (v_ticket_id, v_organization_id, p_author_id, 'public', 'text', p_reply_body, false, p_at)
    returning id into v_reply_message_id;
  end if;

  update public.relay_replies r
  set ticket_id = v_ticket_id,
      message_id = v_reply_message_id
  where r.id = v_claim_id;

  return query select v_ticket_id, v_ticket_number, v_reply_message_id;
end;
$$;

revoke execute on function public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_post_relay_reply(text, text, timestamptz, uuid, uuid, text, timestamptz)
  to service_role;
revoke execute on function public.desk_split_text(
  text, text, timestamptz, uuid, uuid, text, uuid, text, timestamptz
) from public, anon, authenticated;
grant execute on function public.desk_split_text(
  text, text, timestamptz, uuid, uuid, text, uuid, text, timestamptz
) to service_role;
