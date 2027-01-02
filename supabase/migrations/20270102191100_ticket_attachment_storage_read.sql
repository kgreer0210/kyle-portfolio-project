-- Organization members read only public files in the ticket-attachments
-- bucket.
--
-- The old read policy looked for visibility in the stored file's metadata,
-- which the upload never sets, so a member could list and download files
-- attached to internal notes. Visibility lives on the ticket_attachments
-- row, and the policy now reads it there. Files already stored are covered
-- at once, and uploads need no change.
--
-- A member may read a file only when its row is public, belongs to the
-- member's organization and to a Ticket of that organization, and (for a
-- reply's file) to a public message of that same Ticket. The path must also
-- be the one uploadTicketAttachments writes for that row:
-- <organization_id>/<ticket_id>/<message_id or "root">/<file name>, so a
-- mismatched row can't open another Ticket's or another message's file.
-- createSignedAttachmentUrls (src/lib/ticket-attachments.ts) checks the same
-- layout. A file with no row is hidden from members. Admins read every file.

drop policy if exists "ticket_attachments_storage_select" on storage.objects;
create policy "ticket_attachments_storage_select"
on storage.objects
for select
to authenticated
using (
  objects.bucket_id = 'ticket-attachments'
  and (
    public.is_admin()
    or (
      coalesce(objects.metadata->>'visibility', 'public') = 'public'
      and exists (
        select 1
        from public.ticket_attachments a
        join public.tickets t
          on t.id = a.ticket_id
         and t.organization_id = a.organization_id
        where a.storage_path = objects.name
          and a.bucket_id = 'ticket-attachments'
          and a.visibility = 'public'
          and public.is_organization_member(a.organization_id)
          and a.storage_path ~ (
            '^' || a.organization_id::text || '/' || a.ticket_id::text || '/'
            || coalesce(a.message_id::text, 'root') || '/[A-Za-z0-9._-]+$'
          )
          and split_part(a.storage_path, '/', 4) not in ('.', '..')
          and (
            a.message_id is null
            or exists (
              select 1
              from public.ticket_messages m
              where m.id = a.message_id
                and m.ticket_id = a.ticket_id
                and m.organization_id = a.organization_id
                and m.visibility = 'public'
            )
          )
      )
    )
  )
);

-- Undo (a later migration), which exposes internal files to members again:
--
-- drop policy if exists "ticket_attachments_storage_select" on storage.objects;
-- create policy "ticket_attachments_storage_select" on storage.objects
--   for select to authenticated
--   using (bucket_id = 'ticket-attachments'
--     and (public.is_admin()
--       or (public.is_organization_member(((storage.foldername(name))[1])::uuid)
--         and coalesce(metadata->>'visibility', 'public') = 'public')));
