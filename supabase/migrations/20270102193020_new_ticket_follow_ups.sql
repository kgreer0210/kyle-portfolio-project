-- A durable follow-up for every new Portal Ticket and Logged ticket.
-- Add-only: nothing is dropped, one check constraint is widened, and
-- Tickets that already exist get no follow-up.
--
-- 1. ticket_follow_ups.kind gains 'new_ticket': triage, Kyle's Relay alert
--    (Portal only) and the Notion task, resumed by the daily sweep when
--    the request died or a step failed. The alert reuses
--    kyle_alert_attempted_at and kyle_alerted_at, so a resume never sends
--    it twice.
-- 2. An AFTER INSERT trigger on tickets records that row in the same
--    transaction as the Ticket, whoever inserts it. It runs as the owner
--    (security definer, fixed search_path), so a member's direct insert
--    works while ticket_follow_ups stays service-role only. The Channel
--    it reads is final: tickets_force_client_channel ran before the insert.
--
-- Text Tickets are left out: desk_convert_pending_texts records their
-- 'convert' follow-up in its own transaction.
--
-- The code deployed before this one ignores 'new_ticket' rows, so apply
-- this migration before deploying the code that claims them.

alter table public.ticket_follow_ups drop constraint if exists ticket_follow_ups_kind_check;
alter table public.ticket_follow_ups
  add constraint ticket_follow_ups_kind_check check (kind in ('split', 'assignment', 'convert', 'new_ticket'));

create or replace function public.record_new_ticket_follow_up()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.ticket_follow_ups (ticket_id, kind) values (new.id, 'new_ticket');
  return null;
end;
$$;

revoke all on function public.record_new_ticket_follow_up() from public, anon, authenticated;

drop trigger if exists tickets_record_follow_up on public.tickets;
create trigger tickets_record_follow_up
  after insert on public.tickets
  for each row
  when (new.channel <> 'text')
  execute function public.record_new_ticket_follow_up();
