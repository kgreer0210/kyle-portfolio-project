-- Recording a Done notice is idempotent (H4).
--
-- The desk tries desk_record_ticket_delivery again when the call errors. If
-- the first call had committed and only its response was lost, the repeat
-- cancelled the failed notice it had just recorded, so the daily sweep never
-- retried it. Without a status note ID it also added a second row. A Done
-- notice is now identified by its Ticket and done_at, and a repeat for one
-- already recorded returns before anything changes. Only notices for an
-- earlier Done are cancelled.
--
-- Same signature and grants; add-only in effect. A later migration can undo
-- it by restoring the definition in 20270102194030_ticket_deliveries.sql.

-- Record the first attempt's outcome. A repeat for the same message, or for
-- the same Done, writes nothing. A new Done notice cancels the Ticket's
-- earlier failed ones; one recorded after a newer Done's notice is
-- cancelled itself.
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
    if exists (
      select 1 from public.ticket_deliveries d
      where d.ticket_id = p_ticket_id and d.kind = 'done'
        and (d.done_at = p_done_at or d.message_id = v_message_id)
    ) then
      return;
    end if;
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
      where d.ticket_id = p_ticket_id and d.kind = 'done' and d.status = 'failed'
        and d.done_at < p_done_at;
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

revoke execute on function public.desk_record_ticket_delivery(uuid, uuid, text, text, text, text[], timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.desk_record_ticket_delivery(uuid, uuid, text, text, text, text[], timestamptz, timestamptz)
  to service_role;
