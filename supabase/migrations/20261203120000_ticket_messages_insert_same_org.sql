-- A Ticket message's Ticket must belong to the message's organization.
--
-- The member insert policy on ticket_messages (from the already-applied
-- 20260407113000_create_crm_portal.sql, so it is replaced here rather than
-- edited there) checked only the row's organization_id. A portal member
-- could insert a message that names their own organization but another
-- organization's ticket_id. Now the Ticket must be that organization's, for
-- members and admins alike. The desk writes through the service role and
-- its functions take organization_id from the Ticket itself.

drop policy if exists "ticket_messages_member_insert_public_or_admin" on public.ticket_messages;
create policy "ticket_messages_member_insert_public_or_admin"
on public.ticket_messages
for insert
to authenticated
with check (
  exists (
    select 1
    from public.tickets t
    where t.id = ticket_messages.ticket_id
      and t.organization_id = ticket_messages.organization_id
  )
  and (
    public.is_admin()
    or (
      public.is_organization_member(organization_id)
      and author_id = auth.uid()
      and visibility = 'public'
    )
  )
);
