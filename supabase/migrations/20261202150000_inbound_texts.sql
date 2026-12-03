-- Client texts to the Business number (#169).
--
-- 1. Text Tickets have no client login behind them, so tickets.created_by
--    becomes nullable. Portal Tickets still set it. (Idempotent; Logged
--    tickets need the same change.)
-- 2. inbound_texts records each inbound text's Twilio MessageSid before the
--    desk acts on it, so a retried webhook never opens a Ticket twice. It
--    also remembers which number texted about which Ticket, so Kyle's replies
--    go back as texts to the right person.
-- 3. A text that joins an existing Ticket is saved as a client message.
--    inbound_texts.message_id links the text to that message directly, so a
--    `#new` split moves exactly that message, and
--    desk_append_client_text writes the claim, the message and the Ticket
--    update in one transaction: a retried webhook either finds the claim
--    (and posts nothing) or finds nothing written at all.
-- 4. A text that opens a Text Ticket is written the same way
--    (desk_open_text_ticket: the claim, the Ticket and the link in one
--    transaction), so an interrupted request leaves either nothing (the
--    retry opens the Ticket) or a Ticket Kyle's replies can text back.
--    opens_ticket marks the text a Ticket was opened from, including one a
--    `#new` split moved onto its own Ticket; such a text is never split
--    again.
--
-- Provider message IDs are admin-only data (notes/decisions 4): this table
-- is service-role only, like notification_deliveries. Clients never read it;
-- the client-visible ticket_messages row holds only the text's body.

alter table public.tickets alter column created_by drop not null;

create table if not exists public.inbound_texts (
  id uuid primary key default gen_random_uuid(),
  provider_message_id text not null,
  from_number text not null check (from_number ~ '^\+[1-9][0-9]{7,14}$'),
  ticket_id uuid references public.tickets (id) on delete set null,
  -- The client message this text became, when it joined a Ticket.
  message_id uuid references public.ticket_messages (id) on delete set null,
  -- This text opened ticket_id (never a `#new` split candidate).
  opens_ticket boolean not null default false,
  received_at timestamptz not null default timezone('utc', now()),
  created_at timestamptz not null default timezone('utc', now()),
  constraint inbound_texts_provider_message_id_key unique (provider_message_id),
  constraint inbound_texts_message_id_key unique (message_id)
);

create index if not exists inbound_texts_ticket_id_received_at_idx
  on public.inbound_texts (ticket_id, received_at desc)
  where ticket_id is not null;

alter table public.inbound_texts enable row level security;

-- No policies: only the service role (the ticket desk) reads or writes.
revoke all on table public.inbound_texts from anon, authenticated;

-- Both functions below run after the desk looked the sender's number up in
-- contact_phone_numbers, and an admin can remove the number or move it to
-- another client before the write. So each takes the per-number lock that
-- desk_assign_unmatched_texts and desk_record_unmatched_text take
-- (20261202200000_unmatched_texts.sql), then locks the number's row
-- (FOR UPDATE, so replace_contact_phones can't delete or move it until this
-- commits) and checks it is still saved to p_organization_id. If not,
-- nothing is written and the result is 'rerouted': the desk looks the
-- number up again and routes the text from scratch (the new client, or
-- Unmatched).

-- A client text that joins a Ticket, as one transaction: claim the
-- MessageSid, save the text as a public client message, link the two, and
-- bump the Ticket's last activity, reopening a Waiting-on-client or Done
-- Ticket (statusAfterReply in src/lib/ticketDesk/rules.ts). out_status is:
--   'appended'  written; out_previous_status tells the desk whether a Done
--               Ticket was reopened (its Notion task goes back to To do);
--   'duplicate' the MessageSid was already claimed (a retried webhook), so
--               nothing is posted twice;
--   'rerouted'  the number is no longer saved to the Ticket's client.
create or replace function public.desk_append_client_text(
  p_provider_message_id text,
  p_from_number text,
  p_received_at timestamptz,
  p_organization_id uuid,
  p_ticket_id uuid,
  p_body text
)
returns table (out_status text, out_message_id uuid, out_previous_status public.ticket_status)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_organization_id uuid;
  v_status public.ticket_status;
  v_message_id uuid;
  v_owner uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || p_from_number, 0));

  if exists (
    select 1 from public.inbound_texts i where i.provider_message_id = p_provider_message_id
  ) then
    return query select 'duplicate'::text, null::uuid, null::public.ticket_status;
    return;
  end if;

  select c.organization_id into v_owner
  from public.contact_phone_numbers c
  where c.phone_e164 = p_from_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'rerouted'::text, null::uuid, null::public.ticket_status;
    return;
  end if;

  select t.organization_id, t.status
  into v_organization_id, v_status
  from public.tickets t
  where t.id = p_ticket_id
  for update;
  if not found then
    raise exception 'ticket not found' using errcode = 'P0002';
  end if;
  if v_organization_id <> p_organization_id then
    return query select 'rerouted'::text, null::uuid, null::public.ticket_status;
    return;
  end if;

  insert into public.inbound_texts (provider_message_id, from_number, received_at, ticket_id)
  values (p_provider_message_id, p_from_number, p_received_at, p_ticket_id)
  on conflict (provider_message_id) do nothing;
  if not found then
    return query select 'duplicate'::text, null::uuid, null::public.ticket_status;
    return;
  end if;

  insert into public.ticket_messages
    (ticket_id, organization_id, author_id, visibility, channel, body, is_system, created_at)
  values
    (p_ticket_id, v_organization_id, null, 'public', 'text', p_body, false, p_received_at)
  returning id into v_message_id;

  update public.inbound_texts i
  set message_id = v_message_id
  where i.provider_message_id = p_provider_message_id;

  update public.tickets t
  set last_activity_at = p_received_at,
      status = case when t.status in ('waiting_on_client', 'done') then 'open' else t.status end,
      done_at = case when t.status in ('waiting_on_client', 'done') then null else t.done_at end
  where t.id = p_ticket_id;

  -- A Done Ticket reopened: mark its Notion task's reset as pending, with
  -- the reopen, so the Notion poll can't finish it again from the task's
  -- old Done (desk_mark_notion_task_reset, added by
  -- 20261202170000_notion_sync.sql; PL/pgSQL resolves it when this runs).
  -- A live reset claim is kept, not replaced.
  if v_status = 'done' then
    perform public.desk_mark_notion_task_reset(p_ticket_id);
  end if;

  return query select 'appended'::text, v_message_id, v_status;
end;
$$;

-- A client text that opens a Text Ticket, as one transaction: claim the
-- MessageSid, create the Ticket (no created_by: Text Tickets have no client
-- login), and link the text to it as its opener. out_status is 'opened'
-- (out_ticket is the new Ticket's row with organizations.name, so the desk
-- needs no separate read that could fail after this commits), 'duplicate'
-- (already claimed: a retried webhook opens nothing twice), 'rerouted'
-- (the number is no longer saved to p_organization_id) or 'join'.
--
-- The desk chose to open a Ticket from a read made before this call (no
-- Ticket of that client active since p_join_since: the 3-day join rule,
-- TEXT_JOIN_WINDOW_MS in src/lib/ticketDesk/rules.ts). Two texts arriving
-- close together, from one number or from two numbers of the same client,
-- would both have read that and both opened a Ticket. So the decision is
-- checked again here under a per-client intake lock (taken after the
-- number's lock, like every desk function): if the client now has a Ticket
-- active since p_join_since, nothing is written and the result is 'join'
-- with that Ticket in out_ticket, and the desk joins the text to it.
create or replace function public.desk_open_text_ticket(
  p_provider_message_id text,
  p_from_number text,
  p_received_at timestamptz,
  p_organization_id uuid,
  p_title text,
  p_description text,
  p_join_since timestamptz
)
returns table (out_status text, out_ticket jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_ticket public.tickets%rowtype;
  v_owner uuid;
  v_latest public.tickets%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('unmatched_texts:' || p_from_number, 0));

  if exists (
    select 1 from public.inbound_texts i where i.provider_message_id = p_provider_message_id
  ) then
    return query select 'duplicate'::text, null::jsonb;
    return;
  end if;

  select c.organization_id into v_owner
  from public.contact_phone_numbers c
  where c.phone_e164 = p_from_number
  for update;
  if not found or v_owner <> p_organization_id then
    return query select 'rerouted'::text, null::jsonb;
    return;
  end if;

  -- One Ticket-opening text per client at a time; the join decision is
  -- re-made under it, against what earlier texts committed.
  perform pg_advisory_xact_lock(hashtextextended('text_intake:' || p_organization_id::text, 0));
  select t.* into v_latest
  from public.tickets t
  where t.organization_id = p_organization_id
  order by t.last_activity_at desc
  limit 1;
  if found and v_latest.last_activity_at >= p_join_since then
    return query
    select 'join'::text,
      to_jsonb(v_latest) || jsonb_build_object('organizations', jsonb_build_object('name', o.name))
    from public.organizations o
    where o.id = p_organization_id;
    return;
  end if;

  insert into public.inbound_texts (provider_message_id, from_number, received_at, opens_ticket)
  values (p_provider_message_id, p_from_number, p_received_at, true)
  on conflict (provider_message_id) do nothing;
  if not found then
    return query select 'duplicate'::text, null::jsonb;
    return;
  end if;

  insert into public.tickets
    (organization_id, created_by, type, channel, status, priority, category,
      title, description, last_activity_at)
  values
    (p_organization_id, null, 'request', 'text', 'open', 'normal', null,
      p_title, p_description, p_received_at)
  returning * into v_ticket;

  update public.inbound_texts i
  set ticket_id = v_ticket.id
  where i.provider_message_id = p_provider_message_id;

  return query
  select 'opened'::text,
    to_jsonb(v_ticket) || jsonb_build_object('organizations', jsonb_build_object('name', o.name))
  from public.organizations o
  where o.id = p_organization_id;
end;
$$;

revoke execute on function public.desk_open_text_ticket(text, text, timestamptz, uuid, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_open_text_ticket(text, text, timestamptz, uuid, text, text, timestamptz)
  to service_role;

revoke execute on function public.desk_append_client_text(text, text, timestamptz, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.desk_append_client_text(text, text, timestamptz, uuid, uuid, text)
  to service_role;
