import { maxTicketAttachmentBytes, ticketAttachmentBucket } from "@/lib/crm";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { errorSummary, safeOperationError } from "@/lib/safeError";
import { storedFileSize } from "@/lib/ticketUploadProduction";
import { isStagedTicketFile, stagedFileBelongs, type TicketAttachmentFile } from "@/lib/ticketUploads";
import type { TicketMessageVisibility } from "@/types/crm";

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9.\-_]/g, "-");
}

export async function uploadTicketAttachments(args: {
  organizationId: string;
  ticketId: string;
  uploadedBy: string;
  visibility: TicketMessageVisibility;
  files: TicketAttachmentFile[];
  messageId?: string;
}) {
  const supabase = createAdminSupabaseClient();
  const createdAttachments: Array<{
    id: string;
    storage_path: string;
    file_name: string;
    message_id?: string;
  }> = [];

  for (const file of args.files) {
    if (!file || file.size === 0) {
      continue;
    }

    if (file.size > maxTicketAttachmentBytes) {
      throw new Error(
        `${file.name} exceeds the 10MB attachment size limit for tickets.`,
      );
    }

    const storagePath = `${args.organizationId}/${args.ticketId}/${args.messageId || "root"}/${crypto.randomUUID()}-${sanitizeFileName(file.name)}`;
    const bucket = supabase.storage.from(ticketAttachmentBucket);
    const staged = isStagedTicketFile(file) ? file : null;
    let size = file.size;

    const discardMoved = async () => {
      const { error } = await bucket.remove([storagePath]);
      if (error) console.error("Moved ticket attachment removal failed:", errorSummary(error));
    };

    if (isStagedTicketFile(file)) {
      if (!stagedFileBelongs(file, args)) throw safeOperationError("ticketUploadOwner", null);
      // Moving consumes the staged file, so only one submit can take it.
      const { error: moveError } = await bucket.move(file.staged.path, storagePath);
      if (moveError) throw safeOperationError("ticketUploadMove", moveError);
      // The upload URL outlives the move, so measure what actually moved.
      try {
        size = (await storedFileSize(bucket, storagePath)) ?? 0;
        if (size <= 0 || size > maxTicketAttachmentBytes) {
          throw safeOperationError("ticketUploadSize", null);
        }
      } catch (error) {
        await discardMoved();
        throw error;
      }
    } else {
      const { error: uploadError } = await bucket
        .upload(storagePath, file, {
          cacheControl: "3600",
          upsert: false,
          contentType: file.type || undefined,
        });

      if (uploadError) {
        throw uploadError;
      }
    }

    const { data, error: insertError } = await supabase
      .from("ticket_attachments")
      .insert({
        // The upload's ID is the row's, so an upload is attached only once.
        ...(staged ? { id: staged.staged.uploadId } : {}),
        ticket_id: args.ticketId,
        organization_id: args.organizationId,
        message_id: args.messageId || null,
        uploaded_by: args.uploadedBy,
        visibility: args.visibility,
        storage_path: storagePath,
        file_name: file.name,
        mime_type: file.type || null,
        file_size: size,
      })
      .select("id, storage_path, file_name, message_id")
      .single();

    // Only a refusal from the database is certain; without a code the row
    // may have been saved, so the file stays.
    if (staged && insertError?.code) {
      await discardMoved();
    }

    if (insertError || !data) {
      throw insertError || new Error("Unable to save attachment metadata.");
    }

    createdAttachments.push(data as {
      id: string;
      storage_path: string;
      file_name: string;
      message_id?: string;
    });
  }

  return createdAttachments;
}

/**
 * Whether a path is one `uploadTicketAttachments` writes for this Ticket and
 * message: `<organizationId>/<ticketId>/<messageId or "root">/<file name>`.
 * The file name allows only what `sanitizeFileName` leaves, which rules out
 * separators, encoding and traversal. The storage read policy
 * (20270102191100_ticket_attachment_storage_read.sql) checks the same layout.
 */
function isTicketAttachmentPath(
  path: string,
  ticket: { organizationId: string; ticketId: string },
  messageId: string | null,
): boolean {
  const segments = path.split("/");
  if (segments.length !== 4) return false;
  const [organizationId, ticketId, folder, fileName] = segments;
  return (
    Boolean(ticket.organizationId && ticket.ticketId) &&
    organizationId === ticket.organizationId &&
    ticketId === ticket.ticketId &&
    folder === (messageId || "root") &&
    /^[a-zA-Z0-9.\-_]+$/.test(fileName) &&
    fileName !== "." &&
    fileName !== ".."
  );
}

/**
 * Signs download links with the service role. `ticket` is the Ticket the
 * caller already authorized; a path outside its folder gets no link.
 */
export async function createSignedAttachmentUrls<
  T extends {
    id: string;
    storage_path: string;
    file_name: string;
    message_id: string | null;
    file_size?: number | null;
    mime_type?: string | null;
  },
>(attachments: T[], ticket: { organizationId: string; ticketId: string }) {
  const supabase = createAdminSupabaseClient();

  return Promise.all(
    attachments.map(async (attachment) => {
      if (!isTicketAttachmentPath(attachment.storage_path, ticket, attachment.message_id)) {
        console.error("Ticket attachment path refused: outside its Ticket's folder");
        return { ...attachment, signedUrl: null };
      }

      const { data } = await supabase.storage
        .from(ticketAttachmentBucket)
        .createSignedUrl(attachment.storage_path, 60 * 60, {
          download: attachment.file_name,
        });

      return {
        ...attachment,
        signedUrl: data?.signedUrl || null,
      };
    }),
  );
}

