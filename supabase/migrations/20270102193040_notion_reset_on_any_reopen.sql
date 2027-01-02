-- Every reopen of a Done Ticket marks its Notion task's reset as pending
-- in the same transaction, including Kyle's reopen in the admin. Add-only:
-- one trigger function and one trigger; no function is redefined and no
-- existing row changes.
--
-- The admin's reopen (setTicketState) is a plain UPDATE on tickets. Without
-- the marker, a Ticket Kyle set to Done in the admin (notion_status still
-- 'To do') whose task is Done in Notion was finished again by the next
-- sync, with a second Done notice.
--
-- An AFTER UPDATE trigger covers any writer that moves a Ticket out of
-- 'done'. It runs as the owner (security definer, fixed search_path), so an
-- admin's direct update still works while ticket_notion_tasks and
-- desk_mark_notion_task_reset stay service-role only. The Notion sync only
-- moves Tickets into 'done', so it never fires this. The client reopen
-- functions still call desk_mark_notion_task_reset themselves; a second
-- call in the same transaction leaves the same state (one unclaimed token,
-- or reset_requested_again on a live claim).
--
-- The code deployed before this one already honors reset_pending in the
-- sync, so this migration can be applied before or after the deploy.

create or replace function public.mark_notion_reset_on_reopen()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.desk_mark_notion_task_reset(new.id);
  return null;
end;
$$;

revoke all on function public.mark_notion_reset_on_reopen() from public, anon, authenticated;

drop trigger if exists tickets_mark_notion_reset_on_reopen on public.tickets;
create trigger tickets_mark_notion_reset_on_reopen
  after update of status on public.tickets
  for each row
  when (old.status = 'done' and new.status <> 'done')
  execute function public.mark_notion_reset_on_reopen();
