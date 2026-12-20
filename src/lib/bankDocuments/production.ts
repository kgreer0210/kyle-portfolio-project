/**
 * Production adapters for the Bank document service: Supabase (service
 * role, server only) for rows and the private bank-documents bucket, and
 * the ticket desk for Kyle's Relay alert. Errors are rethrown with
 * `safeOperationError`, which keeps only a code and status: a storage or
 * Postgres message can echo a path or value.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { BankFileKind, BankFileType } from "@/lib/bankDocuments/rules";
import {
  createBankDocumentService,
  type AchAuthorizationRecord,
  type BankDocumentAlerts,
  type BankDocumentRecord,
  type BankDocumentStore,
  type BankFileStorage,
  type UploadLinkRecord,
} from "@/lib/bankDocuments/service";
import { getSiteUrl } from "@/lib/crm";
import { errorSummary, safeOperationError } from "@/lib/safeError";
import { createAdminSupabaseClient } from "@/lib/supabase";
import { createProductionTicketDesk } from "@/lib/ticketDesk/production";

export const BANK_DOCUMENT_BUCKET = "bank-documents";

const LINK_COLUMNS =
  "id, organization_id, expires_at, used_at, cancelled_at, upload_started_at, upload_path, bank_document_id";
const DOCUMENT_COLUMNS =
  "id, organization_id, authorization_id, kind, storage_path, file_type, file_size, uploaded_at, deleted_at, alerted_at";
const AUTHORIZATION_COLUMNS = "id, organization_id, created_at, revocation_date";

interface LinkRow {
  id: string;
  organization_id: string;
  expires_at: string;
  used_at: string | null;
  cancelled_at: string | null;
  upload_started_at: string | null;
  upload_path: string | null;
  bank_document_id: string | null;
}

interface AuthorizationRow {
  id: string;
  organization_id: string;
  created_at: string;
  revocation_date: string | null;
}

interface AdminUploadRow {
  id: string;
  started_at: string;
  upload_path: string;
  bank_document_id: string | null;
  ach_authorizations: { organization_id: string };
}

interface DocumentRow {
  id: string;
  organization_id: string;
  authorization_id: string | null;
  kind: BankFileKind;
  storage_path: string;
  file_type: BankFileType;
  file_size: number;
  uploaded_at: string;
  deleted_at: string | null;
  alerted_at: string | null;
}

function toLink(row: LinkRow): UploadLinkRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    cancelledAt: row.cancelled_at,
    uploadStartedAt: row.upload_started_at,
    uploadPath: row.upload_path,
    bankDocumentId: row.bank_document_id,
  };
}

function toAuthorization(row: AuthorizationRow): AchAuthorizationRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    createdAt: new Date(row.created_at).toISOString(),
    revocationDate: row.revocation_date,
  };
}

function toDocument(row: DocumentRow): BankDocumentRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    authorizationId: row.authorization_id,
    kind: row.kind,
    storagePath: row.storage_path,
    fileType: row.file_type,
    fileSize: Number(row.file_size),
    uploadedAt: new Date(row.uploaded_at).toISOString(),
    deletedAt: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
    alertedAt: row.alerted_at,
  };
}

export function createSupabaseBankDocumentStore(supabase: SupabaseClient): BankDocumentStore {
  return {
    async getOrganization(id) {
      const { data, error } = await supabase
        .from("organizations")
        .select("id, name, primary_contact_name")
        .eq("id", id)
        .maybeSingle();
      if (error) throw safeOperationError("bankGetOrganization", error);
      return data
        ? { id: data.id, name: data.name, primaryContactName: data.primary_contact_name ?? null }
        : null;
    },

    async startAuthorization(input) {
      const { data, error } = await supabase
        .from("ach_authorizations")
        .insert({
          organization_id: input.organizationId,
          created_by: input.createdBy,
          created_at: input.now,
        })
        .select("id")
        .single();
      // 23503: no such client.
      if (error?.code === "23503") return null;
      if (error) throw safeOperationError("achStartAuthorization", error);
      return data.id as string;
    },

    async getAuthorization(id) {
      const { data, error } = await supabase
        .from("ach_authorizations")
        .select(AUTHORIZATION_COLUMNS)
        .eq("id", id)
        .is("removed_at", null)
        .maybeSingle();
      if (error) throw safeOperationError("achGetAuthorization", error);
      return data ? toAuthorization(data as AuthorizationRow) : null;
    },

    async listAuthorizations(organizationId) {
      const { data, error } = await supabase
        .from("ach_authorizations")
        .select(AUTHORIZATION_COLUMNS)
        .eq("organization_id", organizationId)
        .is("removed_at", null);
      if (error) throw safeOperationError("achListAuthorizations", error);
      return ((data as AuthorizationRow[] | null) ?? []).map(toAuthorization);
    },

    async listActiveAuthorizations() {
      const { data, error } = await supabase
        .from("ach_authorizations")
        .select("id, organization_id, created_at, organizations!ach_authorizations_organization_id_fkey(name), bank_documents!bank_documents_authorization_id_fkey(kind, deleted_at)")
        .is("removed_at", null)
        .is("revocation_date", null);
      if (error) throw safeOperationError("achListActive", error);
      const rows = (data ?? []) as unknown as Array<{
        id: string;
        organization_id: string;
        created_at: string;
        organizations: { name: string } | null;
        bank_documents: Array<{ kind: BankFileKind; deleted_at: string | null }>;
      }>;
      return rows.map((row) => ({
        id: row.id,
        organizationId: row.organization_id,
        organizationName: row.organizations?.name ?? "Client",
        createdAt: new Date(row.created_at).toISOString(),
        kept: row.bank_documents.filter((file) => !file.deleted_at).map((file) => file.kind),
      }));
    },

    async setRevocationDate(authorizationId, revocationDate) {
      const { data, error } = await supabase
        .from("ach_authorizations")
        .update({ revocation_date: revocationDate })
        .eq("id", authorizationId)
        .is("removed_at", null)
        .select("id");
      if (error) throw safeOperationError("achSetRevocationDate", error);
      return (data?.length ?? 0) > 0;
    },

    async removeAuthorization(input) {
      const { data, error } = await supabase.rpc("ach_remove_authorization", {
        p_authorization_id: input.authorizationId,
        p_removed_by: input.removedBy,
        p_now: input.now,
      });
      const row = (
        data as Array<{
          out_status: "removed" | "not_found" | "has_files";
          out_cancelled_link_ids: string[];
        }> | null
      )?.[0];
      if (error || !row) throw safeOperationError("achRemoveAuthorization", error);
      return { status: row.out_status, cancelledLinkIds: row.out_cancelled_link_ids };
    },

    async createUploadLink(input) {
      const { data, error } = await supabase.rpc("bank_create_upload_link", {
        p_authorization_id: input.authorizationId,
        p_token_hash: input.tokenHash,
        p_created_by: input.createdBy,
        p_now: input.now,
        p_expires_at: input.expiresAt,
      });
      const row = (
        data as Array<{
          out_status: "created" | "not_found" | "slot_filled";
          out_replaced_link_ids: string[];
        }> | null
      )?.[0];
      if (error || !row) throw safeOperationError("bankCreateUploadLink", error);
      return { status: row.out_status, replacedLinkIds: row.out_replaced_link_ids };
    },

    async cancelUploadLinks(authorizationId, now) {
      const { data, error } = await supabase.rpc("bank_cancel_upload_link", {
        p_authorization_id: authorizationId,
        p_now: now,
      });
      if (error) throw safeOperationError("bankCancelUploadLink", error);
      return (data as string[] | null) ?? [];
    },

    async findUploadLink(tokenHash) {
      const { data, error } = await supabase
        .from("bank_upload_links")
        .select(LINK_COLUMNS)
        .eq("token_hash", tokenHash)
        .maybeSingle();
      if (error) throw safeOperationError("bankFindUploadLink", error);
      return data ? toLink(data as LinkRow) : null;
    },

    async findUnusedUploadLink(organizationId) {
      const { data, error } = await supabase
        .from("bank_upload_links")
        .select("authorization_id, expires_at")
        .eq("organization_id", organizationId)
        .is("used_at", null)
        .is("cancelled_at", null)
        .maybeSingle();
      if (error) throw safeOperationError("bankFindUnusedUploadLink", error);
      return data
        ? { authorizationId: data.authorization_id as string, expiresAt: data.expires_at as string }
        : null;
    },

    async startUpload(linkId, now, uploadPath) {
      const { data, error } = await supabase.rpc("bank_start_upload", {
        p_link_id: linkId,
        p_now: now,
        p_upload_path: uploadPath,
      });
      if (error) throw safeOperationError("bankStartUpload", error);
      return data === true;
    },

    async completeUpload(input) {
      const { data, error } = await supabase.rpc("bank_complete_upload", {
        p_link_id: input.linkId,
        p_upload_path: input.uploadPath,
        p_storage_path: input.storagePath,
        p_file_type: input.fileType,
        p_file_size: input.fileSize,
        p_now: input.now,
      });
      if (error) throw safeOperationError("bankCompleteUpload", error);
      const row = (data as Array<{ out_document_id: string; out_created: boolean }> | null)?.[0];
      return row ? { documentId: row.out_document_id, created: row.out_created } : null;
    },

    async startAdminUpload(input) {
      const { data, error } = await supabase.rpc("bank_start_admin_upload", {
        p_upload_id: input.id,
        p_authorization_id: input.authorizationId,
        p_kind: input.kind,
        p_upload_path: input.uploadPath,
        p_created_by: input.createdBy,
        p_now: input.now,
      });
      if (error) throw safeOperationError("bankStartAdminUpload", error);
      return data as "started" | "not_found" | "slot_filled";
    },

    async getAdminUpload(id) {
      const { data, error } = await supabase
        .from("bank_admin_uploads")
        .select("id, started_at, upload_path, bank_document_id, ach_authorizations(organization_id)")
        .eq("id", id)
        .maybeSingle();
      if (error) throw safeOperationError("bankGetAdminUpload", error);
      if (!data) return null;
      const row = data as unknown as AdminUploadRow;
      return {
        id: row.id,
        organizationId: row.ach_authorizations.organization_id,
        startedAt: row.started_at,
        uploadPath: row.upload_path,
        bankDocumentId: row.bank_document_id,
      };
    },

    async completeAdminUpload(input) {
      const { data, error } = await supabase.rpc("bank_complete_admin_upload", {
        p_upload_id: input.uploadId,
        p_storage_path: input.storagePath,
        p_file_type: input.fileType,
        p_file_size: input.fileSize,
        p_now: input.now,
      });
      const row = (
        data as Array<{
          out_status: "recorded" | "slot_filled" | "closed";
          out_cancelled_link_ids: string[];
        }> | null
      )?.[0];
      if (error || !row) throw safeOperationError("bankCompleteAdminUpload", error);
      return { status: row.out_status, cancelledLinkIds: row.out_cancelled_link_ids };
    },

    async listBankDocuments(organizationId) {
      const { data, error } = await supabase
        .from("bank_documents")
        .select(DOCUMENT_COLUMNS)
        .eq("organization_id", organizationId)
        .order("uploaded_at", { ascending: false });
      if (error) throw safeOperationError("bankListDocuments", error);
      return ((data as DocumentRow[] | null) ?? []).map(toDocument);
    },

    async getBankDocument(id) {
      const { data, error } = await supabase
        .from("bank_documents")
        .select(DOCUMENT_COLUMNS)
        .eq("id", id)
        .maybeSingle();
      if (error) throw safeOperationError("bankGetDocument", error);
      return data ? toDocument(data as DocumentRow) : null;
    },

    async markDeleted(id, now, deletedBy) {
      const { data, error } = await supabase
        .from("bank_documents")
        .update({ deleted_at: now, deleted_by: deletedBy })
        .eq("id", id)
        .is("deleted_at", null)
        .select("id");
      if (error) throw safeOperationError("bankMarkDeleted", error);
      return (data?.length ?? 0) > 0;
    },

    async listUploadsToSweep({ startedBefore, now }) {
      const { data, error } = await supabase
        .from("bank_upload_links")
        .select("id, organization_id, used_at")
        .is("swept_at", null)
        .not("upload_started_at", "is", null)
        .lt("upload_started_at", startedBefore)
        .or(`used_at.not.is.null,cancelled_at.not.is.null,expires_at.lte."${now}"`)
        .limit(500);
      if (error) throw safeOperationError("bankListUploadsToSweep", error);
      return (
        (data as Array<{ id: string; organization_id: string; used_at: string | null }> | null) ?? []
      ).map((row) => ({ id: row.id, organizationId: row.organization_id, used: row.used_at !== null }));
    },

    async claimSweep({ linkId, startedBefore, now }) {
      const { data, error } = await supabase.rpc("bank_claim_upload_sweep", {
        p_link_id: linkId,
        p_started_before: startedBefore,
        p_now: now,
      });
      if (error) throw safeOperationError("bankClaimSweep", error);
      const row = (data as Array<{ out_used: boolean; out_document_path: string | null }> | null)?.[0];
      return row ? { used: row.out_used, documentPath: row.out_document_path } : null;
    },

    async releaseSweep(linkId) {
      const { error } = await supabase.from("bank_upload_links").update({ swept_at: null }).eq("id", linkId);
      if (error) throw safeOperationError("bankReleaseSweep", error);
    },

    async listAdminUploadsToSweep(startedBefore) {
      const { data, error } = await supabase
        .from("bank_admin_uploads")
        .select("id, ach_authorizations(organization_id)")
        .is("swept_at", null)
        .lt("started_at", startedBefore)
        .limit(500);
      if (error) throw safeOperationError("bankListAdminUploadsToSweep", error);
      return (
        (data ?? []) as unknown as Array<Pick<AdminUploadRow, "id" | "ach_authorizations">>
      ).map((row) => ({ id: row.id, organizationId: row.ach_authorizations.organization_id }));
    },

    async claimAdminUploadSweep({ uploadId, startedBefore, now }) {
      const { data, error } = await supabase.rpc("bank_claim_admin_upload_sweep", {
        p_upload_id: uploadId,
        p_started_before: startedBefore,
        p_now: now,
      });
      if (error) throw safeOperationError("bankClaimAdminUploadSweep", error);
      const row = (data as Array<{ out_document_path: string | null }> | null)?.[0];
      return row ? { documentPath: row.out_document_path } : null;
    },

    async releaseAdminUploadSweep(uploadId) {
      const { error } = await supabase
        .from("bank_admin_uploads")
        .update({ swept_at: null })
        .eq("id", uploadId);
      if (error) throw safeOperationError("bankReleaseAdminUploadSweep", error);
    },

    async listUnalertedDocuments() {
      const { data, error } = await supabase
        .from("bank_documents")
        .select("id, organization_id")
        .is("alerted_at", null)
        .order("uploaded_at", { ascending: true })
        .limit(100);
      if (error) throw safeOperationError("bankListUnalerted", error);
      return ((data as Array<{ id: string; organization_id: string }> | null) ?? []).map((row) => ({
        id: row.id,
        organizationId: row.organization_id,
      }));
    },

    async markAlerted(documentId, now) {
      const { error } = await supabase
        .from("bank_documents")
        .update({ alerted_at: now })
        .eq("id", documentId)
        .is("alerted_at", null);
      if (error) throw safeOperationError("bankMarkAlerted", error);
    },
  };
}

export function createSupabaseBankFileStorage(supabase: SupabaseClient): BankFileStorage {
  const bucket = () => supabase.storage.from(BANK_DOCUMENT_BUCKET);
  return {
    async createUploadSlot(path) {
      // No upsert: once a file arrives, the slot can't replace it.
      const { data, error } = await bucket().createSignedUploadUrl(path);
      if (error || !data) throw safeOperationError("bankCreateUploadSlot", error);
      return { token: data.token };
    },

    async copy(from, to) {
      const { error } = await bucket().copy(from, to);
      if (!error) return;
      // An earlier try already copied it: keep that file.
      let there: boolean;
      try {
        there = (await bucket().exists(to)).data;
      } catch (existsError) {
        throw safeOperationError("bankCopyFile", existsError);
      }
      if (!there) throw safeOperationError("bankCopyFile", error);
    },

    async removeFolder(folder, keep) {
      const { data, error } = await bucket().list(folder, { limit: 1000 });
      if (error) throw safeOperationError("bankListFolder", error);
      const paths = (data ?? [])
        .map((entry) => `${folder}/${entry.name}`)
        .filter((path) => path !== keep);
      if (paths.length === 0) return;
      const removed = await bucket().remove(paths);
      if (removed.error) throw safeOperationError("bankRemoveFolder", removed.error);
    },

    async read(path) {
      // The SDK answers { data: false, error } for a missing file and throws
      // for any other failure.
      let found: boolean;
      try {
        found = (await bucket().exists(path)).data;
      } catch (error) {
        throw safeOperationError("bankFileExists", error);
      }
      if (!found) return null;
      const { data, error } = await bucket().download(path);
      if (error || !data) throw safeOperationError("bankReadFile", error);
      return new Uint8Array(await data.arrayBuffer());
    },

    async remove(path) {
      const { error } = await bucket().remove([path]);
      if (error) throw safeOperationError("bankRemoveFile", error);
    },

    async signedDownloadUrl(path, fileName, seconds) {
      const { data, error } = await bucket().createSignedUrl(path, seconds, { download: fileName });
      if (error || !data) throw safeOperationError("bankSignDownload", error);
      return data.signedUrl;
    },
  };
}

/** Kyle's Relay alert, through the desk. Never throws. */
export const deskBankDocumentAlerts: BankDocumentAlerts = {
  async bankDocumentReceived(input) {
    try {
      return await createProductionTicketDesk().alertBankDocumentReceived(input);
    } catch (error) {
      console.error("[bank-documents] Relay alert failed:", errorSummary(error));
      return "failed";
    }
  },
};

export function createProductionBankDocumentService() {
  const supabase = createAdminSupabaseClient();
  return createBankDocumentService({
    store: createSupabaseBankDocumentStore(supabase),
    files: createSupabaseBankFileStorage(supabase),
    alerts: deskBankDocumentAlerts,
    clock: { now: () => new Date() },
    siteUrl: getSiteUrl(),
  });
}
