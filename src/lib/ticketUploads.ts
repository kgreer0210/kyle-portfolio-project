/**
 * Direct uploads of Ticket attachments, shared by the browser and the server.
 * Vercel caps request bodies at 4.5 MB, so the browser sends each file
 * straight to Supabase Storage and submits only a claim for it.
 */

export const ticketUploadsRoute = "/api/crm/tickets/uploads";
/** Form field holding one claim per uploaded file. */
export const stagedAttachmentsField = "stagedAttachments";
/** Marks a claim so the Sentry scrubber can find it. */
export const uploadClaimPrefix = "kygr_upload_";

/** Who may use an upload. `ticketId` is null for a Ticket not created yet. */
export interface TicketUploadOwner {
  userId: string;
  organizationId: string;
  ticketId: string | null;
}

export interface TicketUploadRequestFile {
  name: string;
  size: number;
  type: string;
}

export interface TicketUploadSlot {
  /** Single-use signed URL the browser PUTs the file to. Never log it. */
  uploadUrl: string;
  /** The Content-Type to send with the file. */
  contentType: string;
  /** What the form submits in place of the file. Never log it. */
  claim: string;
}

/** A verified upload waiting in staging; `size` is the stored size. */
export interface StagedTicketFile {
  name: string;
  size: number;
  type: string;
  staged: { uploadId: string; path: string; owner: TicketUploadOwner };
}

export type TicketAttachmentFile = File | StagedTicketFile;

export function isStagedTicketFile(file: TicketAttachmentFile): file is StagedTicketFile {
  return "staged" in file;
}

/** Whether a verified upload was issued for the place it is being attached. */
export function stagedFileBelongs(
  file: StagedTicketFile,
  target: { uploadedBy: string; organizationId: string; ticketId: string; messageId?: string },
): boolean {
  const { owner } = file.staged;
  return (
    owner.userId === target.uploadedBy &&
    owner.organizationId === target.organizationId &&
    owner.ticketId === (target.messageId ? target.ticketId : null)
  );
}
