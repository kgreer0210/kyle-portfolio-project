-- Tickets, Ticket messages and their attachments are written only by the
-- server (service role). The signed-in connection keeps read access.
--
-- The member insert policies let a signed-in client write around the ticket
-- desk through the Supabase API: Tickets with any state, priority or cost,
-- messages flagged as system messages, attachment rows naming any path, and
-- files in the bucket. Every write in the app, admin edits included, already
-- goes through the service role, so the write policies and grants go.
--
-- Revoking UPDATE on the table also removes the column-level UPDATE grants
-- on tickets (20261202140000_ticket_channel_and_number.sql). The
-- force_client_channel triggers stay as a second guard. Grants on
-- storage.objects are shared by every bucket, so only this bucket's write
-- policies are dropped.

drop policy if exists "tickets_member_insert_or_admin" on public.tickets;
drop policy if exists "tickets_admin_update" on public.tickets;
drop policy if exists "ticket_messages_member_insert_public_or_admin" on public.ticket_messages;
drop policy if exists "ticket_attachments_member_insert_public_or_admin" on public.ticket_attachments;

revoke insert, update, delete, truncate, references, trigger
  on table public.tickets, public.ticket_messages, public.ticket_attachments
  from public, anon, authenticated;

grant select on table public.tickets, public.ticket_messages, public.ticket_attachments
  to authenticated;

drop policy if exists "ticket_attachments_storage_insert" on storage.objects;
drop policy if exists "ticket_attachments_storage_update" on storage.objects;

-- Undo (a later migration), which reopens the direct writes above:
--
-- grant insert, delete, truncate, references, trigger
--   on table public.tickets, public.ticket_messages, public.ticket_attachments
--   to anon, authenticated;
-- grant update on table public.ticket_messages, public.ticket_attachments
--   to anon, authenticated;
-- do $$
-- declare
--   v_columns text;
-- begin
--   select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into v_columns
--   from pg_attribute a
--   where a.attrelid = 'public.tickets'::regclass
--     and a.attnum > 0 and not a.attisdropped and a.attname <> 'number';
--   execute format('grant update (%s) on table public.tickets to authenticated', v_columns);
-- end
-- $$;
-- create policy "tickets_member_insert_or_admin" on public.tickets
--   for insert to authenticated
--   with check (public.is_admin()
--     or (public.is_organization_member(organization_id) and created_by = auth.uid()));
-- create policy "tickets_admin_update" on public.tickets
--   for update to authenticated
--   using (public.is_admin()) with check (public.is_admin());
-- create policy "ticket_messages_member_insert_public_or_admin" on public.ticket_messages
--   for insert to authenticated
--   with check (
--     exists (select 1 from public.tickets t
--       where t.id = ticket_messages.ticket_id
--         and t.organization_id = ticket_messages.organization_id)
--     and (public.is_admin()
--       or (public.is_organization_member(organization_id)
--         and author_id = auth.uid() and visibility = 'public')));
-- create policy "ticket_attachments_member_insert_public_or_admin" on public.ticket_attachments
--   for insert to authenticated
--   with check (public.is_admin()
--     or (public.is_organization_member(organization_id)
--       and uploaded_by = auth.uid() and visibility = 'public'));
-- create policy "ticket_attachments_storage_insert" on storage.objects
--   for insert to authenticated
--   with check (bucket_id = 'ticket-attachments'
--     and (public.is_admin()
--       or (public.is_organization_member(((storage.foldername(name))[1])::uuid)
--         and coalesce(metadata->>'visibility', 'public') = 'public')));
-- create policy "ticket_attachments_storage_update" on storage.objects
--   for update to authenticated
--   using (bucket_id = 'ticket-attachments'
--     and (public.is_admin()
--       or (public.is_organization_member(((storage.foldername(name))[1])::uuid)
--         and coalesce(metadata->>'visibility', 'public') = 'public')))
--   with check (bucket_id = 'ticket-attachments'
--     and (public.is_admin()
--       or (public.is_organization_member(((storage.foldername(name))[1])::uuid)
--         and coalesce(metadata->>'visibility', 'public') = 'public')));
