-- Database tests for the Notion reset an admin's reopen marks pending. Run
-- with supabase/tests/run-ticket-desk-tests.sh. Never run against a real project.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null

insert into auth.users (id, email)
values ('00000000-0000-0000-0000-0000000b5a01', 'reopen-admin@example.test');
insert into public.profiles (id, email, role)
values ('00000000-0000-0000-0000-0000000b5a01', 'reopen-admin@example.test', 'admin');
insert into public.organizations (id, name, slug)
values ('00000000-0000-0000-0000-0000000b5c01', 'Reopen Co', 'reopen-co');
insert into public.tickets (id, organization_id, created_by, channel, status, title, description)
values
  ('00000000-0000-0000-0000-0000000b5f01', '00000000-0000-0000-0000-0000000b5c01', null, 'portal', 'open', 'T', 'D'),
  ('00000000-0000-0000-0000-0000000b5f02', '00000000-0000-0000-0000-0000000b5c01', null, 'portal', 'done', 'T2', 'D');
insert into public.ticket_notion_tasks (ticket_id, organization_id, notion_task_id, notion_status)
values ('00000000-0000-0000-0000-0000000b5f01', '00000000-0000-0000-0000-0000000b5c01', 'notion-task-m5', 'To do');

set role service_role;

-- The desk's updateTicket: a plain UPDATE fenced on status and updated_at.
create function pg_temp.set_state(p_ticket uuid, p_from public.ticket_status, p_to public.ticket_status)
returns int language plpgsql as $$
declare v_count int;
begin
  update public.tickets
  set status = p_to,
      done_at = case when p_to = 'done' then now() end,
      last_activity_at = now()
  where id = p_ticket and status = p_from
    and updated_at = (select updated_at from public.tickets where id = p_ticket);
  get diagnostics v_count = row_count;
  return v_count;
end $$;

create function pg_temp.sync_done(p_ticket uuid) returns int language sql as $$
  select count(*)::int from public.desk_complete_ticket_from_notion(
    p_ticket, (select updated_at from public.tickets where id = p_ticket), now(), 'Done');
$$;

create function pg_temp.claim(p_ticket uuid) returns uuid language sql as $$
  select public.desk_claim_notion_task_reset(p_ticket, reset_pending, task_revision)
  from public.ticket_notion_tasks where ticket_id = p_ticket;
$$;

do $$
declare
  v_ticket uuid := '00000000-0000-0000-0000-0000000b5f01';
  v_to public.ticket_status;
  v_token uuid;
  t record;
begin
  foreach v_to in array array['open', 'waiting_on_client']::public.ticket_status[] loop
    -- Changes that reopen no Done Ticket mark nothing.
    assert pg_temp.set_state(v_ticket, 'open', 'waiting_on_client') = 1;
    assert pg_temp.set_state(v_ticket, 'waiting_on_client', 'open') = 1;
    assert pg_temp.set_state(v_ticket, 'open', 'done') = 1;
    update public.tickets set status = 'done', last_activity_at = now() where id = v_ticket;
    assert (select reset_pending from public.ticket_notion_tasks where ticket_id = v_ticket) is null,
      'no reopen: nothing pending';

    -- A reopen that loses its fence, or rolls back, marks nothing.
    update public.tickets set status = v_to, done_at = null
    where id = v_ticket and status = 'done' and updated_at = '2000-01-01';
    begin
      perform pg_temp.set_state(v_ticket, 'done', v_to);
      raise exception 'roll back';
    exception when raise_exception then null;
    end;
    assert (select reset_pending from public.ticket_notion_tasks where ticket_id = v_ticket) is null,
      'a reopen that did not commit marks nothing';

    -- Done in the admin (marker still To do), then reopened in the admin.
    assert pg_temp.set_state(v_ticket, 'done', v_to) = 1;
    select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
    assert t.notion_status = 'To do' and t.reset_pending is not null
      and t.reset_claimed_at is null and not t.reset_requested_again,
      'admin reopen to ' || v_to || ': Notion reset pending';
    assert pg_temp.sync_done(v_ticket) = 0, 'admin reopen: the sync cannot finish it from the old Done';

    v_token := pg_temp.claim(v_ticket);
    assert public.desk_finish_notion_task_reset(v_ticket, v_token) = 'finished', 'reset finished';
    assert (select reset_pending from public.ticket_notion_tasks where ticket_id = v_ticket) is null,
      'the reset leaves nothing pending';

    -- The sync's own Done marks nothing.
    assert pg_temp.sync_done(v_ticket) = 1, 'a later Done finishes the Ticket';
    select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
    assert t.notion_status = 'Done' and t.reset_pending is null, 'the sync''s Done marks no reset';

    -- Done by the sync, then reopened in the admin.
    assert pg_temp.set_state(v_ticket, 'done', v_to) = 1;
    select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
    assert t.notion_status = 'Done' and t.reset_pending is not null,
      'admin reopen after the sync''s Done: Notion reset pending';
    v_token := pg_temp.claim(v_ticket);
    assert public.desk_finish_notion_task_reset(v_ticket, v_token) = 'finished';
    select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
    assert t.notion_status = 'To do' and t.reset_pending is null, 'marker back to To do';

    -- An admin reopen while a claim is live keeps the holder's claim.
    perform pg_temp.set_state(v_ticket, v_to, 'done');
    perform pg_temp.set_state(v_ticket, 'done', v_to);
    v_token := pg_temp.claim(v_ticket);
    perform pg_temp.set_state(v_ticket, v_to, 'done');
    perform pg_temp.set_state(v_ticket, 'done', v_to);
    select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
    assert t.reset_pending = v_token and t.reset_claimed_at is not null and t.reset_requested_again,
      'admin reopen during a live claim: claim kept, reset asked again';
    assert public.desk_finish_notion_task_reset(v_ticket, v_token) = 'again';
    assert public.desk_finish_notion_task_reset(v_ticket, pg_temp.claim(v_ticket)) = 'finished';

    update public.tickets set status = 'open' where id = v_ticket;
  end loop;

  -- A client's reopen still leaves one unclaimed reset.
  perform pg_temp.set_state(v_ticket, 'open', 'done');
  perform public.desk_post_ticket_reply(v_ticket, null, 'public', 'portal', 'again', null, now(), true);
  select * into t from public.ticket_notion_tasks where ticket_id = v_ticket;
  assert t.reset_pending is not null and t.reset_claimed_at is null and not t.reset_requested_again,
    'client reopen: one unclaimed reset';
  assert public.desk_finish_notion_task_reset(v_ticket, pg_temp.claim(v_ticket)) = 'finished';

  -- A Ticket with no Notion task reopens as before.
  assert pg_temp.set_state('00000000-0000-0000-0000-0000000b5f02', 'done', 'open') = 1, 'no task: reopens';

  perform pg_temp.set_state(v_ticket, 'open', 'done');
end $$;
reset role;

-- An admin's direct update through the signed-in connection still works.
set role authenticated;
set request.jwt.claims = '{"sub":"00000000-0000-0000-0000-0000000b5a01","role":"authenticated"}';
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000b5a01';
update public.tickets set status = 'open', done_at = null where id = '00000000-0000-0000-0000-0000000b5f01';
reset role;
reset request.jwt.claims;
reset request.jwt.claim.sub;

do $$
declare v_role text;
begin
  assert (select reset_pending from public.ticket_notion_tasks
    where ticket_id = '00000000-0000-0000-0000-0000000b5f01') is not null,
    'signed-in admin reopen: Notion reset pending';
  foreach v_role in array array['anon', 'authenticated'] loop
    assert not has_table_privilege(v_role, 'public.ticket_notion_tasks', 'select, insert, update, delete'),
      v_role || ' has no access to task links';
    assert not has_function_privilege(v_role, 'public.desk_mark_notion_task_reset(uuid)', 'execute'),
      v_role || ' cannot mark a reset';
    assert not has_function_privilege(v_role, 'public.mark_notion_reset_on_reopen()', 'execute'),
      v_role || ' cannot run the trigger function';
  end loop;
end $$;

\o
select 'admin_reopen_notion database tests passed';
