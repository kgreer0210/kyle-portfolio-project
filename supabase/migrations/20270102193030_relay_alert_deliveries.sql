-- Durable, once-only delivery of the Relay alerts no follow-up retries:
-- client messages, Pending texts, Unmatched texts and Bank documents. New
-- Tickets' alerts keep using ticket_follow_ups. Add-only, with no backfill.
--
-- One row per subject. The desk records it as 'sending' right before the
-- send and records the outcome after. Only 'owed' (nothing went out on any
-- channel) is tried again, by the daily sweep, a bounded number of times.
-- A row left 'sending' by a request that died may have reached Kyle, so it
-- is never sent again, like 'uncertain'. relay_alerts stays the log of
-- each text.
--
-- Service role only. The code deployed before this ignores the table, so
-- apply this migration before deploying the code that uses it.

create table if not exists public.relay_alert_deliveries (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid references public.tickets (id) on delete cascade,
  message_id uuid unique references public.ticket_messages (id) on delete cascade,
  conversation_message_id uuid unique
    references public.text_conversation_messages (id) on delete cascade,
  unmatched_text_id uuid unique references public.unmatched_texts (id) on delete cascade,
  bank_document_id uuid unique references public.bank_documents (id) on delete cascade,
  body text not null,
  state text not null default 'sending'
    check (state in ('sending', 'owed', 'delivered', 'uncertain', 'abandoned')),
  delivered_via text check (delivered_via in ('text', 'email', 'discord')),
  attempts integer not null default 1 check (attempts >= 1),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint relay_alert_deliveries_subject_check
    check (num_nonnulls(message_id, conversation_message_id, unmatched_text_id, bank_document_id) = 1),
  constraint relay_alert_deliveries_ticket_check check ((ticket_id is null) = (message_id is null)),
  constraint relay_alert_deliveries_via_check check ((state = 'delivered') = (delivered_via is not null))
);

create index if not exists relay_alert_deliveries_owed_idx
  on public.relay_alert_deliveries (created_at)
  where state = 'owed';
create index if not exists relay_alert_deliveries_ticket_id_idx
  on public.relay_alert_deliveries (ticket_id)
  where ticket_id is not null;

alter table public.relay_alert_deliveries enable row level security;
revoke all on table public.relay_alert_deliveries from anon, authenticated;
grant select, insert, update on table public.relay_alert_deliveries to service_role;

-- Record a subject's delivery as 'sending'. Returns the row plus
-- 'claimed': false, writing nothing, when the subject already had one.
create or replace function public.desk_start_relay_delivery(
  p_ticket_id uuid,
  p_message_id uuid,
  p_conversation_message_id uuid,
  p_unmatched_text_id uuid,
  p_bank_document_id uuid,
  p_body text,
  p_at timestamptz
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.relay_alert_deliveries%rowtype;
begin
  insert into public.relay_alert_deliveries
    (ticket_id, message_id, conversation_message_id, unmatched_text_id, bank_document_id,
     body, created_at, updated_at)
  values
    (p_ticket_id, p_message_id, p_conversation_message_id, p_unmatched_text_id, p_bank_document_id,
     p_body, p_at, p_at)
  on conflict do nothing
  returning * into v_row;
  if found then
    return to_jsonb(v_row) || jsonb_build_object('claimed', true);
  end if;

  select * into v_row from public.relay_alert_deliveries d
  where d.message_id = p_message_id
     or d.conversation_message_id = p_conversation_message_id
     or d.unmatched_text_id = p_unmatched_text_id
     or d.bank_document_id = p_bank_document_id;
  if not found then
    raise exception 'relay alert delivery not found' using errcode = 'P0002';
  end if;
  return to_jsonb(v_row) || jsonb_build_object('claimed', false);
end;
$$;

-- Take an 'owed' delivery for one more attempt. Null when it isn't owed.
create or replace function public.desk_claim_relay_delivery(p_id uuid, p_at timestamptz)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.relay_alert_deliveries%rowtype;
begin
  update public.relay_alert_deliveries d
  set state = 'sending', attempts = d.attempts + 1, updated_at = p_at
  where d.id = p_id and d.state = 'owed'
  returning * into v_row;
  if not found then
    return null;
  end if;
  return to_jsonb(v_row);
end;
$$;

revoke execute on function public.desk_start_relay_delivery(uuid, uuid, uuid, uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_start_relay_delivery(uuid, uuid, uuid, uuid, uuid, text, timestamptz)
  to service_role;
revoke execute on function public.desk_claim_relay_delivery(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.desk_claim_relay_delivery(uuid, timestamptz) to service_role;
