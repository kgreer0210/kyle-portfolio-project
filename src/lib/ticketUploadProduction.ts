import type { SupabaseClient } from "@supabase/supabase-js";
import { ticketAttachmentBucket } from "@/lib/crm";
import { createMemoryRateLimiter, hashForBucket, longestDenial } from "@/lib/rateLimit";
import { errorSummary, safeOperationError } from "@/lib/safeError";
import { getSharedRateLimiter } from "@/lib/sharedRateLimiter";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { getSupabaseServiceRoleKey } from "@/lib/supabase/env";
import type { TicketUploadOwner } from "@/lib/ticketUploads";
import {
  createTicketUploads,
  readSubmittedAttachments,
  stagingFolder,
  type TicketUploadStorage,
} from "@/lib/ticketUploadService";

type Bucket = ReturnType<SupabaseClient["storage"]["from"]>;

/** The stored size of a file in the bucket, or null when it isn't there. */
export async function storedFileSize(bucket: Bucket, path: string): Promise<number | null> {
  const { data, error } = await bucket.info(path);
  if (error) {
    // Storage versions differ: a NoSuchKey code, or a 404 in either field.
    const code = "code" in error ? error.code : undefined;
    const missing =
      code === "NoSuchKey" ||
      (code === undefined && (error.status === 404 || String(error.statusCode) === "404"));
    if (missing) return null;
    throw safeOperationError("ticketUploadInfo", error);
  }
  if (typeof data.size !== "number") throw safeOperationError("ticketUploadInfo", null);
  return data.size;
}

function createSupabaseUploadStorage(supabase: SupabaseClient): TicketUploadStorage {
  const bucket = () => supabase.storage.from(ticketAttachmentBucket);
  return {
    async createUploadUrl(path) {
      const { data, error } = await bucket().createSignedUploadUrl(path, { upsert: false });
      if (error || !data) throw safeOperationError("ticketUploadSign", error);
      return data.signedUrl;
    },
    sizeOf: (path) => storedFileSize(bucket(), path),
    async usedUploadIds(uploadIds) {
      const { data, error } = await supabase.from("ticket_attachments").select("id").in("id", uploadIds);
      if (error) throw safeOperationError("ticketUploadUsed", error);
      return (data ?? []).map((row: { id: string }) => row.id);
    },
    async listOldest(limit) {
      const { data, error } = await bucket().list(stagingFolder, {
        limit,
        sortBy: { column: "name", order: "asc" },
      });
      if (error) throw safeOperationError("ticketUploadList", error);
      return (data ?? []).map((entry) => entry.name);
    },
    async remove(paths) {
      const { error } = await bucket().remove(paths);
      if (error) throw safeOperationError("ticketUploadRemove", error);
    },
  };
}

export function createProductionTicketUploads() {
  return createTicketUploads({
    storage: createSupabaseUploadStorage(createAdminSupabaseClient()),
    // Always set wherever uploads work; the service derives its own key.
    secret: getSupabaseServiceRoleKey(),
    now: () => new Date(),
  });
}

/** The files a submitted Ticket or reply form carries, direct uploads verified. */
export function withStagedAttachments(formData: FormData, owner: TicketUploadOwner, files: File[]) {
  return readSubmittedAttachments(formData, owner, files, createProductionTicketUploads);
}

/** Never throws: a failed sweep waits for the next one. */
export async function sweepAbandonedTicketUploads(): Promise<void> {
  try {
    await createProductionTicketUploads().sweepAbandoned();
  } catch (error) {
    console.error("Staged ticket attachment sweep failed:", errorSummary(error));
  }
}

// Each request covers one submission of up to five files.
const PER_MINUTE = { limit: 10, windowSeconds: 60 };
const PER_HOUR = { limit: 60, windowSeconds: 60 * 60 };
const memoryLimiter = createMemoryRateLimiter();

/** Seconds to wait when this signed-in user is over their limit, else null. */
export async function ticketUploadRateLimit(userId: string): Promise<number | null> {
  const { limiter, hashSecret } = getSharedRateLimiter(memoryLimiter, "ticket-upload");
  const userHash = hashForBucket(hashSecret, "ticket-upload-user", userId);
  return longestDenial(
    await limiter.hit([
      { key: `ticket-upload-user-m:${userHash}`, ...PER_MINUTE },
      { key: `ticket-upload-user-h:${userHash}`, ...PER_HOUR },
    ]),
  );
}
