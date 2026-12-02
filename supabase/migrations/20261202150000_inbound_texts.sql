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

-- A client text that joins a Ticket, as one transaction: claim the
-- MessageSid, save the text as a public client message, link the two, and
-- bump the Ticket's last activity, reopening a Waiting-on-client or Done
-- Ticket (statusAfterReply in src/lib/ticketDesk/rules.ts). Returns no row
-- when the MessageSid was already claimed (a retried webhook), so nothing is
-- posted twice. previous_status tells the desk whether a Done Ticket was
-- reopened (its Notion task goes back to To do).
create or replace function public.desk_append_client_text(
  p_provider_message_id text,
  p_from_number text,
  p_received_at timestamptz,
  p_ticket_id uuid,
  p_body text
)
returns table (message_id uuid, previous_status public.ticket_status)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_organization_id uuid;
  v_status public.ticket_status;
  v_message_id uuid;
begin
  insert into public.inbound_texts (provider_message_id, from_number, received_at, ticket_id)
  values (p_provider_message_id, p_from_number, p_received_at, p_ticket_id)
  on conflict (provider_message_id) do nothing;
  if not found then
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

  return query select v_message_id, v_status;
end;
$$;

revoke execute on function public.desk_append_client_text(text, text, timestamptz, uuid, text)
  from public, anon, authenticated;
grant execute on function public.desk_append_client_text(text, text, timestamptz, uuid, text)
  to service_role;
