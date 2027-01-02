import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { maxTicketAttachmentsPerSubmission, validateAttachmentSelection } from "@/lib/crm";
import { errorSummary } from "@/lib/safeError";
import {
  stagedAttachmentsField,
  uploadClaimPrefix,
  type TicketAttachmentFile,
  type StagedTicketFile,
  type TicketUploadOwner,
  type TicketUploadRequestFile,
  type TicketUploadSlot,
} from "@/lib/ticketUploads";

/**
 * Staged files sit in one flat folder of the `ticket-attachments` bucket,
 * named `<issued at ms>-<upload id>` so the oldest list first. No
 * `ticket_attachments` row names that folder, so members can't read it.
 */
export const stagingFolder = "staging";
const STAGED_NAME = /^(\d{13})-[0-9a-f-]{36}$/;

const CLAIM_LIFETIME_MS = 60 * 60 * 1000;
/** Longer than the claim and the two hours a signed upload URL lasts. */
const ABANDONED_AFTER_MS = 3 * 60 * 60 * 1000;
const SWEEP_BATCH = 100;
const MAX_NAME_LENGTH = 255;
const MAX_CLAIM_LENGTH = 4096;

export const uploadUnavailableMessage =
  "Your attachments couldn't be used. They may have expired. Please try again.";

export interface TicketUploadStorage {
  /** A single-use signed upload URL for `path`, without upsert. */
  createUploadUrl(path: string): Promise<string>;
  /** Move a file. False when `from` is gone, as when another move took it. */
  move(from: string, to: string): Promise<boolean>;
  /** The stored size in bytes, or null when there is no such file. */
  sizeOf(path: string): Promise<number | null>;
  /** Which of these upload IDs already became attachments. */
  usedUploadIds(uploadIds: string[]): Promise<string[]>;
  /** Names in the staging folder, oldest first. */
  listOldest(limit: number): Promise<string[]>;
  remove(paths: string[]): Promise<void>;
}

interface ClaimPayload extends TicketUploadOwner {
  uploadId: string;
  issuedAt: number;
  name: string;
  type: string;
}

type Invalid = { status: "invalid"; error: string };
const invalid = (error: string = uploadUnavailableMessage): Invalid => ({ status: "invalid", error });

function stagedPath(claim: Pick<ClaimPayload, "issuedAt" | "uploadId">) {
  return `${stagingFolder}/${claim.issuedAt}-${claim.uploadId}`;
}

function cleanName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join("") || "attachment";
}

/** The declared type is only recorded; anything odd is recorded as unknown. */
function cleanType(type: string): string {
  const cleaned = type.trim().toLowerCase();
  return cleaned.length <= 127 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(cleaned)
    ? cleaned
    : "";
}

export function createTicketUploads(deps: {
  storage: TicketUploadStorage;
  secret: string;
  now: () => Date;
}) {
  const { storage } = deps;
  const key = createHmac("sha256", deps.secret).update("kygr-ticket-upload-claim-v1").digest();
  const sign = (body: string) => createHmac("sha256", key).update(body).digest("base64url");

  function encode(payload: ClaimPayload): string {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${uploadClaimPrefix}${body}.${sign(body)}`;
  }

  function decode(claim: string): ClaimPayload | null {
    if (claim.length > MAX_CLAIM_LENGTH || !claim.startsWith(uploadClaimPrefix)) return null;
    const [body, signature, extra] = claim.slice(uploadClaimPrefix.length).split(".");
    if (!body || !signature || extra !== undefined) return null;
    const given = Buffer.from(signature);
    const expected = Buffer.from(sign(body));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ClaimPayload;
  }

  async function removeQuietly(paths: string[]) {
    if (paths.length === 0) return;
    try {
      await storage.remove(paths);
    } catch (error) {
      console.error("Staged ticket attachment removal failed:", errorSummary(error));
    }
  }

  return {
    async issue(
      owner: TicketUploadOwner,
      requested: TicketUploadRequestFile[],
    ): Promise<{ status: "issued"; uploads: TicketUploadSlot[] } | Invalid> {
      const files = requested.map((file) => ({
        name: cleanName(file.name),
        size: file.size,
        type: cleanType(file.type),
      }));
      const error = validateAttachmentSelection(files);
      if (error) return invalid(error);
      if (files.length === 0 || files.some((file) => !(file.size > 0))) {
        return invalid("Choose a file that isn't empty.");
      }

      const issuedAt = deps.now().getTime();
      const uploads = await Promise.all(
        files.map(async ({ name, type }) => {
          const payload: ClaimPayload = { ...owner, uploadId: randomUUID(), issuedAt, name, type };
          return {
            uploadUrl: await storage.createUploadUrl(stagedPath(payload)),
            contentType: type || "application/octet-stream",
            claim: encode(payload),
          };
        }),
      );
      return { status: "issued", uploads };
    },

    /**
     * Check claims and take their files before anything is saved. Each file
     * moves to a name only this call knows, so of two submits racing on one
     * claim the second is refused here. `otherFiles` counts files sent in
     * the form itself, which share the limit.
     */
    async claim(
      owner: TicketUploadOwner,
      claims: string[],
      otherFiles = 0,
    ): Promise<{ status: "claimed"; files: StagedTicketFile[] } | Invalid> {
      if (claims.length + otherFiles > maxTicketAttachmentsPerSubmission) {
        return invalid(`You can attach up to ${maxTicketAttachmentsPerSubmission} files.`);
      }

      const now = deps.now().getTime();
      const payloads: ClaimPayload[] = [];
      for (const claim of claims) {
        const payload = decode(claim);
        if (
          !payload ||
          payload.userId !== owner.userId ||
          payload.organizationId !== owner.organizationId ||
          payload.ticketId !== owner.ticketId ||
          now - payload.issuedAt > CLAIM_LIFETIME_MS ||
          payloads.some((seen) => seen.uploadId === payload.uploadId)
        ) {
          return invalid();
        }
        payloads.push(payload);
      }
      if (payloads.length === 0) return { status: "claimed", files: [] };

      const used = await storage.usedUploadIds(payloads.map((payload) => payload.uploadId));
      if (used.length > 0) return invalid();

      // Still a staged name, so the sweep removes a file never attached.
      const paths = payloads.map(({ issuedAt }) => stagedPath({ issuedAt, uploadId: randomUUID() }));
      const moves = await Promise.allSettled(
        payloads.map((payload, index) => storage.move(stagedPath(payload), paths[index])),
      );
      const taken = paths.filter((_, index) => {
        const move = moves[index];
        return move.status === "fulfilled" && move.value;
      });
      if (taken.length < paths.length) {
        await removeQuietly(taken);
        for (const move of moves) if (move.status === "rejected") throw move.reason;
        return invalid();
      }

      const sizes = await Promise.all(paths.map((path) => storage.sizeOf(path)));
      const files: StagedTicketFile[] = [];
      for (const [index, payload] of payloads.entries()) {
        const size = sizes[index];
        if (size === null || size <= 0) {
          await removeQuietly(paths);
          return invalid();
        }
        files.push({
          name: payload.name,
          size,
          type: payload.type,
          staged: { uploadId: payload.uploadId, path: paths[index], owner: { ...owner } },
        });
      }

      const error = validateAttachmentSelection(files);
      if (error) {
        await removeQuietly(paths);
        return invalid(error);
      }
      return { status: "claimed", files };
    },

    /** Remove staged files nobody claimed. Returns how many went. */
    async sweepAbandoned(): Promise<number> {
      const cutoff = deps.now().getTime() - ABANDONED_AFTER_MS;
      const names = await storage.listOldest(SWEEP_BATCH);
      const abandoned = names.filter((name) => {
        const match = STAGED_NAME.exec(name);
        return match !== null && Number(match[1]) < cutoff;
      });
      if (abandoned.length > 0) await storage.remove(abandoned.map((name) => `${stagingFolder}/${name}`));
      return abandoned.length;
    },
  };
}

export type TicketUploads = ReturnType<typeof createTicketUploads>;

/**
 * The files a submitted Ticket or reply form carries: any sent in the form
 * itself (older open tabs) plus the verified claims for direct uploads.
 */
export async function readSubmittedAttachments(
  formData: FormData,
  owner: TicketUploadOwner,
  files: File[],
  uploads: () => TicketUploads,
): Promise<{ status: "ok"; files: TicketAttachmentFile[] } | Invalid> {
  const entries = formData.getAll(stagedAttachmentsField);
  if (entries.length === 0) return { status: "ok", files };
  const claims = entries.filter((entry): entry is string => typeof entry === "string");
  if (claims.length !== entries.length) return invalid();

  const result = await uploads().claim(owner, claims, files.length);
  return result.status === "claimed" ? { status: "ok", files: [...files, ...result.files] } : result;
}
