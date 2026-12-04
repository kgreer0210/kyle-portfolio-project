-- Inbox intake (#185, spec #184). Add-only: no table, column or function
-- is dropped, so rolling back the app needs no schema change.
--
-- 1. text_conversations: one admin-only text conversation per client
--    organization (the Inbox).
-- 2. text_conversation_messages: every Business-number text to or from
--    that client. A client text that joins an Open or Waiting-on-client
--    Ticket links its Ticket and Ticket message; any other client text is a
--    Pending text (pending_state 'pending'), grouped with the client's
--    other pending texts (pending_group_id). Delivery status columns are
--    for outbound texts (a later ticket fills them).
-- 3. inbound_texts.conversation_message_id links each claimed MessageSid to
--    the conversation message it became.
-- 4. relay_alerts can now be about a Pending text (conversation_message_id,
--    no Ticket), and relay_replies can record a reply rejected because its
--    alert was about one ('pending_text').
-- 5. desk_receive_client_text: a saved client's text in one transaction,
--    replacing desk_append_client_text and desk_open_text_ticket for the
--    desk (both stay in the database, unused). The 3-day join rule is
--    retired: a text joins the client's most recently active Open or
--    Waiting-on-client Ticket, never a Done one, and otherwise is pending.
--
-- Both new tables are admin-only data (like unmatched_texts): RLS on, admins
-- read, only the service role (the ticket desk) writes. Clients and portal
-- code never read them (src/app/__tests__/inboxAdminOnly.test.ts).

create table if not exists public.text_conversations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  -- The latest text in the conversation, for the Inbox's order.
  last_message_at timestamptz not null default timezone('utc', now()),
  created_at timestamptz not null default timezone('utc', now()),
  constraint text_conversations_organization_id_key unique (organization_id),
  -- Lets a message's (conversation, organization) pair be a foreign key.
  constraint text_conversations_id_organization_id_key unique (id, organization_id)
);

create index if not exists text_conversations_last_message_at_idx
  on public.text_conversations (last_message_at desc);

create table if not exists public.text_conversation_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null,
  organization_id uuid not null,
  direction text not null check (direction in ('in', 'out')),
  body text not null,
  from_number text check (from_number is null or from_number ~ '^\+[1-9][0-9]{7,14}$'),
  to_number text check (to_number is null or to_number ~ '^\+[1-9][0-9]{7,14}$'),
  -- Twilio MessageSid.
  provider_message_id text,
  -- Outbound texts: Twilio's latest status, applied forward only.
  delivery_status text check (
    delivery_status in ('queued', 'accepted', 'sending', 'sent', 'delivered', 'failed', 'undelivered')
  ),
  delivery_status_at timestamptz,
  delivery_error_code text,
  -- Pending texts: what became of them. Null for a text that joined a
  -- Ticket on arrival, and for outbound texts.
  pending_state text check (
    pending_state in ('pending', 'answered', 'archived', 'converted', 'attached')
  ),
  pending_group_id uuid,
  ticket_id uuid references public.tickets (id) on delete set null,
  ticket_message_id uuid references public.ticket_messages (id) on delete set null,
  -- Kyle, for outbound texts.
  author_id uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  constraint text_conversation_messages_conversation_fkey
    foreign key (conversation_id, organization_id)
    references public.text_conversations (id, organization_id) on delete cascade,
  constraint text_conversation_messages_provider_message_id_key unique (provider_message_id),
  constraint text_conversation_messages_ticket_message_id_key unique (ticket_message_id),
  constraint text_conversation_messages_pending_group_check
    check ((pending_state is null) = (pending_group_id is null)),
  constraint text_conversation_messages_inbound_author_check
    check (direction = 'out' or author_id is null)
);

create index if not exists text_conversation_messages_conversation_created_at_idx
  on public.text_conversation_messages (conversation_id, created_at);

create index if not exists text_conversation_messages_pending_idx
  on public.text_conversation_messages (conversation_id, created_at desc)
  where pending_state = 'pending';

create index if not exists text_conversation_messages_pending_group_id_idx
  on public.text_conversation_messages (pending_group_id)
  where pending_group_id is not null;

create index if not exists text_conversation_messages_ticket_id_idx
  on public.text_conversation_messages (ticket_id)
  where ticket_id is not null;

alter table public.text_conversations enable row level security;
alter table public.text_conversation_messages enable row level security;

revoke all on table public.text_conversations from anon, authenticated;
revoke all on table public.text_conversation_messages from anon, authenticated;
grant select on table public.text_conversations to authenticated;
grant select on table public.text_conversation_messages to authenticated;
-- The desk writes both tables through the service-role client. Grant it
-- explicitly: new tables don't get default grants on every project.
grant select, insert, update, delete on table public.text_conversations to service_role;
grant select, insert, update, delete on table public.text_conversation_messages to service_role;

drop policy if exists "Admins can read text conversations" on public.text_conversations;
create policy "Admins can read text conversations"
  on public.text_conversations
  for select
  to authenticated
  using (public.is_admin());

drop policy if exists "Admins can read text conversation messages" on public.text_conversation_messages;
create policy "Admins can read text conversation messages"
  on public.text_conversation_messages
  for select
  to authenticated
  using (public.is_admin());

alter table public.inbound_texts
  add column if not exists conversation_message_id uuid
    references public.text_conversation_messages (id) on delete set null;
alter table public.inbound_texts
  drop constraint if exists inbound_texts_conversation_message_id_key;
alter table public.inbound_texts
  add constraint inbound_texts_conversation_message_id_key unique (conversation_message_id);

-- Alerts about a Pending text have no Ticket.
alter table public.relay_alerts
  add column if not exists conversation_message_id uuid
    references public.text_conversation_messages (id) on delete cascade;
alter table public.relay_alerts drop constraint if exists relay_alerts_subject_check;
alter table public.relay_alerts
  add constraint relay_alerts_subject_check
    check (num_nonnulls(ticket_id, unmatched_text_id, conversation_message_id) = 1);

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
      'pending_text'
    )
  );

-- A saved client's text to the Business number, as one transaction. It
-- runs after the desk looked the sender's number up, so (like
-- desk_append_client_text) it takes the per-number lock, locks the
-- number's contact_phone_numbers row and checks it is still saved to
-- p_organization_id. Then, under the per-client intake lock (taken after
-- the number's lock, like every desk function), it claims the MessageSid
-- and decides where the text goes, against what earlier texts committed,
-- so two close texts can't split between a Ticket and pending:
--   'joined'    the client's most recently active Open or Waiting-on-client
--               Ticket: a public client message, linked to the claim and to
--               the conversation message, with last activity bumped and a
--               Waiting Ticket back to Open. out_ticket is the Ticket's row
--               (before the update) with organizations.name, so the desk
--               needs no read that could fail after the commit;
--               out_previous_status is its state before. A Done Ticket is
--               never joined or reopened.
--   'pending'   no such Ticket: a Pending text in the client's
--               conversation, in the same pending group as the client's
--               other pending texts (out_pending_group_id).
--   'duplicate' the MessageSid was already claimed (a retried webhook):
--               nothing is written twice.
--   'rerouted'  the number is no longer saved to p_organization_id: nothing
--               written; the desk routes the text again.
create or replace function public.desk_receive_client_text(
  p_provider_message_id text,
  p_from_number text,
  p_to_number text,
  p_received_at timestamptz,
  p_organization_id uuid,
  p_body text
)
returns table (
  out_status text,
  out_ticket jsonb,
  out_previous_status public.ticket_status,
  out_message_id uuid,
  out_conversation_message_id uuid,
  out_pending_group_id uuid
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_owner uuid;
  v_ticket public.tickets%rowtype;
  v_conversation_id uuid;
  v_message_id uuid;
  v_conversation_message_id uuid;
  v_group uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || p_from_number, 0));

  if exists (
    select 1 from public.inbound_texts i where i.provider_message_id = p_provider_message_id
  ) then
    return query select 'duplicate'::text, null::jsonb, null::public.ticket_status, null::uuid, null::uuid, null::uuid;
    return;
  end if;

  select c.organization_id into v_owner
  from public.contact_phone_numbers c
  where c.phone_e164 = p_from_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'rerouted'::text, null::jsonb, null::public.ticket_status, null::uuid, null::uuid, null::uuid;
    return;
  end if;

  -- One client text per client at a time: where it goes is decided under
  -- this lock, never from the desk's earlier read.
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));

  insert into public.inbound_texts (provider_message_id, from_number, received_at)
  values (p_provider_message_id, p_from_number, p_received_at)
  on conflict (provider_message_id) do nothing;
  if not found then
    return query select 'duplicate'::text, null::jsonb, null::public.ticket_status, null::uuid, null::uuid, null::uuid;
    return;
  end if;

  insert into public.text_conversations as tc (organization_id, last_message_at)
  values (p_organization_id, p_received_at)
  on conflict (organization_id) do update
    set last_message_at = greatest(tc.last_message_at, excluded.last_message_at)
  returning tc.id into v_conversation_id;

  select t.* into v_ticket
  from public.tickets t
  where t.organization_id = p_organization_id
    and t.status in ('open', 'waiting_on_client')
  order by t.last_activity_at desc, t.created_at desc
  limit 1
  for update;

  if found then
    insert into public.ticket_messages
      (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
    values
      (v_ticket.id, p_organization_id, null, 'public', 'text', p_body, false, p_received_at)
    returning id into v_message_id;

    insert into public.text_conversation_messages
      (conversation_id, organization_id, direction, body, from_number, to_number,
        provider_message_id, ticket_id, ticket_message_id, created_at)
    values
      (v_conversation_id, p_organization_id, 'in', p_body, p_from_number, p_to_number,
        p_provider_message_id, v_ticket.id, v_message_id, p_received_at)
    returning id into v_conversation_message_id;

    update public.inbound_texts i
    set ticket_id = v_ticket.id,
        message_id = v_message_id,
        conversation_message_id = v_conversation_message_id
    where i.provider_message_id = p_provider_message_id;

    update public.tickets t
    set last_activity_at = p_received_at,
        status = case when t.status = 'waiting_on_client' then 'open' else t.status end
    where t.id = v_ticket.id;

    return query
    select 'joined'::text,
      to_jsonb(v_ticket) || jsonb_build_object('organizations', jsonb_build_object('name', o.name)),
      v_ticket.status,
      v_message_id,
      v_conversation_message_id,
      null::uuid
    from public.organizations o
    where o.id = p_organization_id;
    return;
  end if;

  -- A Pending text: it joins the client's current pending group, if any.
  select m.pending_group_id into v_group
  from public.text_conversation_messages m
  where m.conversation_id = v_conversation_id
    and m.pending_state = 'pending'
  order by m.created_at desc
  limit 1;
  if v_group is null then
    v_group := gen_random_uuid();
  end if;

  insert into public.text_conversation_messages
    (conversation_id, organization_id, direction, body, from_number, to_number,
      provider_message_id, pending_state, pending_group_id, created_at)
  values
    (v_conversation_id, p_organization_id, 'in', p_body, p_from_number, p_to_number,
      p_provider_message_id, 'pending', v_group, p_received_at)
  returning id into v_conversation_message_id;

  update public.inbound_texts i
  set conversation_message_id = v_conversation_message_id
  where i.provider_message_id = p_provider_message_id;

  return query
  select 'pending'::text, null::jsonb, null::public.ticket_status, null::uuid,
    v_conversation_message_id, v_group;
end;
$$;

revoke execute on function public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)
  from public, anon, authenticated;
grant execute on function public.desk_receive_client_text(text, text, text, timestamptz, uuid, text)
  to service_role;
