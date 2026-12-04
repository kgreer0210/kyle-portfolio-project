-- Held texts (#177, spec #176, ADR-0003, GLOSSARY.md "Held text").
--
-- A saved client's text to the Business number that would open a new
-- Ticket is held for Kyle instead. This migration lays the shared schema
-- for held texts; later work (approving, answering, ignoring, the admin
-- tab) builds on it.
--
-- 1. held_conversations: a client's held texts waiting together, with a
--    short number shown as `H7`. Like tickets.number, the number is
--    assigned only by the database (a trigger and a sequence no other role
--    can touch) and never changes. Its state is held, approved, answered or
--    ignored, with the time each was reached, the Ticket an approval
--    opened, and who settled it. A client has at most one conversation in
--    state 'held' at a time: later texts join it.
-- 2. held_texts: each held text (sender, body with the media marker, time
--    received), linked to its inbound_texts claim.
-- 3. relay_alerts can be a held-text alert: exactly one of ticket_id,
--    unmatched_text_id and held_conversation_id.
-- 4. relay_replies can record the held conversation a reply answered, the
--    outcomes 'approved' and 'answered', and the held rejection reasons.
-- 5. ticket_follow_ups can be kind 'approval' (the steps after Kyle
--    approves a held conversation into a Ticket).
-- 6. desk_hold_client_text writes a held text in one transaction keyed by
--    its MessageSid. No Ticket is opened at intake.
--
-- Admin-only data (notes/decisions 4): admins may read held_conversations
-- and held_texts; only the service role (the ticket desk) writes. Clients
-- never see them; a held text reaches a client's view only after approval,
-- as the new Ticket's messages.

create table if not exists public.held_conversations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  -- Set by held_conversations_assign_number on insert; never changes.
  number bigint not null,
  state text not null default 'held'
    check (state in ('held', 'approved', 'answered', 'ignored')),
  held_at timestamptz not null default timezone('utc', now()),
  approved_at timestamptz,
  answered_at timestamptz,
  ignored_at timestamptz,
  -- The Ticket an approval opened.
  ticket_id uuid references public.tickets (id) on delete set null,
  -- The admin who settled it, for the admin record (null for SMS).
  settled_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  constraint held_conversations_number_key unique (number),
  constraint held_conversations_state_time_check check (
    (state <> 'approved' or approved_at is not null)
    and (state <> 'answered' or answered_at is not null)
    and (state <> 'ignored' or ignored_at is not null)
  )
);

-- One waiting conversation per client: later texts join it.
create unique index if not exists held_conversations_one_waiting_idx
  on public.held_conversations (organization_id)
  where state = 'held';

-- The admin list: newest first, open ones on top.
create index if not exists held_conversations_state_held_at_idx
  on public.held_conversations (state, held_at desc);

create sequence if not exists public.held_conversations_number_seq as bigint
  owned by public.held_conversations.number;

-- Nobody but the owner (through the trigger below) touches the sequence.
revoke all on sequence public.held_conversations_number_seq
  from public, anon, authenticated, service_role;

create or replace function public.assign_held_conversation_number()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.number := nextval('public.held_conversations_number_seq');
  return new;
end;
$$;

revoke all on function public.assign_held_conversation_number() from public, anon, authenticated;

drop trigger if exists held_conversations_assign_number on public.held_conversations;
create trigger held_conversations_assign_number
  before insert on public.held_conversations
  for each row execute function public.assign_held_conversation_number();

-- Kyle's replies (`#ok H7`, `#H7 …`) route by the number: it never changes.
create or replace function public.keep_held_conversation_number()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.number is distinct from old.number then
    raise exception 'held_conversations.number is assigned on insert and never changes'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.keep_held_conversation_number() from public, anon, authenticated;

drop trigger if exists held_conversations_keep_number on public.held_conversations;
create trigger held_conversations_keep_number
  before update on public.held_conversations
  for each row execute function public.keep_held_conversation_number();

create table if not exists public.held_texts (
  id uuid primary key default gen_random_uuid(),
  held_conversation_id uuid not null references public.held_conversations (id) on delete cascade,
  -- The text's MessageSid claim (inbound_texts is service-role only).
  inbound_text_id uuid not null references public.inbound_texts (id) on delete cascade,
  from_number text not null check (from_number ~ '^\+[1-9][0-9]{7,14}$'),
  -- The text, with the media marker (textBodyWithMedia).
  body text not null,
  received_at timestamptz not null,
  created_at timestamptz not null default timezone('utc', now()),
  constraint held_texts_inbound_text_id_key unique (inbound_text_id)
);

create index if not exists held_texts_conversation_received_at_idx
  on public.held_texts (held_conversation_id, received_at, created_at);

alter table public.held_conversations enable row level security;
alter table public.held_texts enable row level security;

revoke all on table public.held_conversations from anon, authenticated;
revoke all on table public.held_texts from anon, authenticated;
grant select on table public.held_conversations to authenticated;
grant select on table public.held_texts to authenticated;

-- The desk writes both through the service-role client. The number column
-- gets no UPDATE at all: table UPDATE is replaced by column-level UPDATE on
-- every other column, so a column added later needs its own grant.
grant select, insert, delete on table public.held_conversations to service_role;
grant select, insert, update, delete on table public.held_texts to service_role;
revoke update on table public.held_conversations from public, anon, authenticated, service_role;
grant update (state, approved_at, answered_at, ignored_at, ticket_id, settled_by)
  on table public.held_conversations to service_role;

drop policy if exists "Admins can read held conversations" on public.held_conversations;
create policy "Admins can read held conversations"
  on public.held_conversations
  for select
  to authenticated
  using (public.is_admin());

drop policy if exists "Admins can read held texts" on public.held_texts;
create policy "Admins can read held texts"
  on public.held_texts
  for select
  to authenticated
  using (public.is_admin());

-- Held-text Relay alerts.
alter table public.relay_alerts
  add column if not exists held_conversation_id uuid
    references public.held_conversations (id) on delete cascade;
alter table public.relay_alerts drop constraint if exists relay_alerts_subject_check;
alter table public.relay_alerts
  add constraint relay_alerts_subject_check
    check (num_nonnulls(ticket_id, unmatched_text_id, held_conversation_id) = 1);

-- `#ok H7` and `#H7 …` need an alert about that conversation in the window.
create index if not exists relay_alerts_routable_held_sent_at_idx
  on public.relay_alerts (held_conversation_id, sent_at desc)
  where held_conversation_id is not null and (provider_message_id is not null or pending);

-- Replies about held texts: what they settled, or why they were rejected.
alter table public.relay_replies
  add column if not exists held_conversation_id uuid
    references public.held_conversations (id) on delete set null;
alter table public.relay_replies drop constraint if exists relay_replies_outcome_check;
alter table public.relay_replies
  add constraint relay_replies_outcome_check
    check (outcome in ('relayed', 'split', 'ignored', 'approved', 'answered', 'rejected'));
alter table public.relay_replies drop constraint if exists relay_replies_reason_check;
alter table public.relay_replies
  add constraint relay_replies_reason_check check (
    reason in (
      'no_recent_alert',
      'unknown_ticket',
      'empty',
      'nothing_to_split',
      'no_admin_profile',
      'unmatched_text',
      'already_assigned',
      'unconfirmed_alert',
      -- Held texts: an ignored conversation; an answer that couldn't be
      -- texted; `#ok` on an alert that isn't a held-text alert; an unknown
      -- `H` number; a held command before it is supported.
      'held_ignored',
      'held_not_sendable',
      'not_held_alert',
      'unknown_held',
      'held_not_supported'
    )
  );

-- The steps after an approval: acknowledgement, triage, alert, Notion task.
alter table public.ticket_follow_ups drop constraint if exists ticket_follow_ups_kind_check;
alter table public.ticket_follow_ups
  add constraint ticket_follow_ups_kind_check check (kind in ('split', 'assignment', 'approval'));

-- A saved client's text that, by the desk's earlier read, would open a new
-- Ticket, as one transaction keyed by its MessageSid. out_status is:
--   'held'      claimed and held: out_conversation is the conversation
--               (with organizations.name), out_is_new whether this text
--               started it, out_held_text the held text. Returned whole, so
--               the desk needs no read after the commit that could fail and
--               turn the retry into a duplicate that never alerts Kyle;
--   'duplicate' the MessageSid was already claimed (a retried webhook);
--   'rerouted'  the number is no longer saved to p_organization_id
--               (nothing written; the desk routes the text again);
--   'join'      the client now has a Ticket active since p_join_since
--               (nothing written; out_ticket is that Ticket, with
--               organizations.name, and the desk joins the text to it).
-- Locks as desk_open_text_ticket: the per-number lock, the number's row,
-- then the per-client intake lock, under which the decision is re-made in
-- order: an active Ticket, then the client's waiting held conversation,
-- then a new one. So two texts close together, from one number or two of
-- the client's, land in one conversation (or both join one Ticket).
create or replace function public.desk_hold_client_text(
  p_provider_message_id text,
  p_from_number text,
  p_received_at timestamptz,
  p_organization_id uuid,
  p_body text,
  p_join_since timestamptz
)
returns table (
  out_status text,
  out_ticket jsonb,
  out_conversation jsonb,
  out_is_new boolean,
  out_held_text jsonb
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_owner uuid;
  v_latest public.tickets%rowtype;
  v_inbound_id uuid;
  v_conversation public.held_conversations%rowtype;
  v_is_new boolean := false;
  v_held_text public.held_texts%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || p_from_number, 0));

  if exists (
    select 1 from public.inbound_texts i where i.provider_message_id = p_provider_message_id
  ) then
    return query select 'duplicate'::text, null::jsonb, null::jsonb, null::boolean, null::jsonb;
    return;
  end if;

  select c.organization_id into v_owner
  from public.contact_phone_numbers c
  where c.phone_e164 = p_from_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'rerouted'::text, null::jsonb, null::jsonb, null::boolean, null::jsonb;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  select t.* into v_latest
  from public.tickets t
  where t.organization_id = p_organization_id
  order by t.last_activity_at desc
  limit 1;
  if found and v_latest.last_activity_at >= p_join_since then
    return query
    select 'join'::text,
      to_jsonb(v_latest) || jsonb_build_object('organizations', jsonb_build_object('name', o.name)),
      null::jsonb, null::boolean, null::jsonb
    from public.organizations o
    where o.id = p_organization_id;
    return;
  end if;

  insert into public.inbound_texts (provider_message_id, from_number, received_at)
  values (p_provider_message_id, p_from_number, p_received_at)
  on conflict (provider_message_id) do nothing
  returning id into v_inbound_id;
  if v_inbound_id is null then
    return query select 'duplicate'::text, null::jsonb, null::jsonb, null::boolean, null::jsonb;
    return;
  end if;

  select h.* into v_conversation
  from public.held_conversations h
  where h.organization_id = p_organization_id
    and h.state = 'held'
  for update;
  if not found then
    insert into public.held_conversations (organization_id, held_at)
    values (p_organization_id, p_received_at)
    returning * into v_conversation;
    v_is_new := true;
  end if;

  insert into public.held_texts (held_conversation_id, inbound_text_id, from_number, body, received_at)
  values (v_conversation.id, v_inbound_id, p_from_number, p_body, p_received_at)
  returning * into v_held_text;

  return query
  select 'held'::text,
    null::jsonb,
    to_jsonb(v_conversation) || jsonb_build_object('organizations', jsonb_build_object('name', o.name)),
    v_is_new,
    to_jsonb(v_held_text)
  from public.organizations o
  where o.id = p_organization_id;
end;
$$;

revoke execute on function public.desk_hold_client_text(text, text, timestamptz, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_hold_client_text(text, text, timestamptz, uuid, text, timestamptz)
  to service_role;
