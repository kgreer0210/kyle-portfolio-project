import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real Supabase client over a fake Storage and PostgREST API, with
// response shapes recorded from Supabase Storage.
const api = vi.hoisted(() => ({
  client: null as unknown,
  objects: new Map<string, number>(),
  rows: [] as Array<Record<string, unknown>>,
  upsertHeaders: [] as Array<string | null>,
  failInfo: false,
  failInsert: false,
}));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: () => api.client }));

import { createSignedAttachmentUrls, uploadTicketAttachments } from "@/lib/ticket-attachments";
import { createProductionTicketUploads, withStagedAttachments } from "@/lib/ticketUploadProduction";
import { stagedAttachmentsField } from "@/lib/ticketUploads";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = () => json({ statusCode: "404", error: "not_found", message: "Object not found" }, 400);
const bucket = "ticket-attachments";

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
  const path = decodeURIComponent(url.pathname);

  if (path === "/rest/v1/ticket_attachments") {
    if (init?.method === "POST") {
      if (api.failInsert || api.rows.some((row) => row.id === body.id)) {
        return json({ code: "23505", message: "duplicate key", details: null, hint: null }, 409);
      }
      api.rows.push(body);
      return json(body, 201);
    }
    const ids = (url.searchParams.get("id") ?? "").replace(/^in\.\(|\)$/g, "").split(",");
    return json(api.rows.filter((row) => ids.includes(String(row.id))).map((row) => ({ id: row.id })));
  }

  const route = path.replace("/storage/v1/object/", "");
  if (route.startsWith(`upload/sign/${bucket}/`)) {
    api.upsertHeaders.push(new Headers(init?.headers).get("x-upsert"));
    return json({ url: `/object/${route}?token=signed-token` });
  }
  if (route.startsWith(`info/${bucket}/`)) {
    if (api.failInfo) return json({ statusCode: "500", error: "internal", message: "boom" }, 500);
    const name = route.slice(`info/${bucket}/`.length);
    const size = api.objects.get(name);
    return size === undefined ? notFound() : json({ id: "o1", name, bucket_id: bucket, size, content_type: "text/html" });
  }
  if (route === "move") {
    const size = api.objects.get(body.sourceKey);
    if (size === undefined) return notFound();
    api.objects.delete(body.sourceKey);
    api.objects.set(body.destinationKey, size);
    return json({ message: "Successfully moved" });
  }
  if (route === `list/${bucket}`) {
    return json(
      [...api.objects.keys()]
        .filter((key) => key.startsWith(`${body.prefix}/`))
        .sort()
        .map((key) => ({ id: key, name: key.slice(body.prefix.length + 1) })),
    );
  }
  if (route === bucket && init?.method === "DELETE") {
    for (const key of body.prefixes) api.objects.delete(key);
    return json([]);
  }
  if (route.startsWith(`sign/${bucket}/`)) return json({ signedURL: `/object/${route}?token=t` });
  throw new Error(`unexpected ${init?.method} ${path}`);
}

const owner = {
  userId: "55555555-5555-4555-8555-555555555555",
  organizationId: "11111111-1111-4111-8111-111111111111",
  ticketId: "22222222-2222-4222-8222-222222222222",
};
const messageId = "33333333-3333-4333-8333-333333333333";

async function staged(type = "image/heic") {
  const uploads = createProductionTicketUploads();
  const issued = await uploads.issue(owner, [{ name: "My photo.HEIC", size: 5, type }]);
  if (issued.status !== "issued") throw new Error(issued.error);
  const [slot] = issued.uploads;
  const path = new URL(slot.uploadUrl).pathname.split(`/upload/sign/${bucket}/`)[1];
  api.objects.set(path, 7_000_000);
  return { uploads, slot, path };
}

async function claimed(type?: string) {
  const { uploads, slot, path } = await staged(type);
  const result = await uploads.claim(owner, [slot.claim]);
  if (result.status !== "claimed") throw new Error(result.error);
  return { uploads, slot, path, files: result.files };
}

const target = {
  organizationId: owner.organizationId,
  ticketId: owner.ticketId,
  uploadedBy: owner.userId,
  visibility: "internal" as const,
  messageId,
};

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-key");
  const client: SupabaseClient = createClient("https://project.supabase.test", "test-service-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fakeFetch },
  });
  Object.assign(api, { client, objects: new Map(), rows: [], upsertHeaders: [], failInfo: false, failInsert: false });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("staged Ticket attachments in Supabase", () => {
  it("issues a staging URL without upsert and moves the file into the Ticket's layout", async () => {
    const { uploads, slot, path, files } = await claimed();
    expect(path).toMatch(/^staging\/\d{13}-[0-9a-f-]{36}$/);
    expect(api.upsertHeaders).toEqual([null]);

    await uploadTicketAttachments({ ...target, files });

    expect(api.objects.has(path)).toBe(false);
    const [row] = api.rows;
    expect(row).toMatchObject({
      id: files[0].staged.uploadId,
      ticket_id: owner.ticketId,
      message_id: messageId,
      visibility: "internal",
      file_name: "My photo.HEIC",
      mime_type: "image/heic",
      file_size: 7_000_000,
    });
    const storagePath = String(row.storage_path);
    expect(storagePath.startsWith(`${owner.organizationId}/${owner.ticketId}/${messageId}/`)).toBe(true);
    expect([...api.objects.keys()]).toEqual([storagePath]);
    const [signed] = await createSignedAttachmentUrls(
      [{ id: "a", storage_path: storagePath, file_name: "x", message_id: messageId }],
      owner,
    );
    expect(signed.signedUrl).not.toBeNull();

    api.objects.set(path, 10);
    expect(await uploads.claim(owner, [slot.claim])).toMatchObject({ status: "invalid" });
  });

  it("records an empty type as unknown", async () => {
    const { slot, files } = await claimed("");
    expect(slot.contentType).toBe("application/octet-stream");
    await uploadTicketAttachments({ ...target, files });
    expect(api.rows[0].mime_type).toBeNull();
  });

  it("records the size of the file actually moved", async () => {
    const { files } = await claimed();
    api.objects.set(files[0].staged.path, 42);
    await uploadTicketAttachments({ ...target, files });
    expect(api.rows[0].file_size).toBe(42);
  });

  it("leaves nothing behind when the row can't be saved", async () => {
    const { files } = await claimed();
    api.failInsert = true;
    await expect(uploadTicketAttachments({ ...target, files })).rejects.toMatchObject({ code: "23505" });
    expect(api.objects.size).toBe(0);
  });

  it("refuses to attach a file issued for someone else", async () => {
    const { files } = await claimed();
    await expect(uploadTicketAttachments({ ...target, uploadedBy: "someone-else", files })).rejects.toThrow();
    expect(api.objects.has(files[0].staged.path)).toBe(true);
    expect(api.rows).toEqual([]);
  });

  it("treats a missing file as invalid and a storage outage as an error", async () => {
    const { uploads, slot, path } = await staged();
    api.failInfo = true;
    await expect(uploads.claim(owner, [slot.claim])).rejects.toThrow();
    api.failInfo = false;
    api.objects.delete(path);
    expect(await uploads.claim(owner, [slot.claim])).toMatchObject({ status: "invalid" });
  });

  it("gives a file to only one of two claims made at once", async () => {
    const { uploads, slot, path } = await staged();
    const results = await Promise.all([uploads.claim(owner, [slot.claim]), uploads.claim(owner, [slot.claim])]);
    expect(results.map((result) => result.status).sort()).toEqual(["claimed", "invalid"]);
    expect(api.objects.has(path)).toBe(false);
    expect([...api.objects.keys()]).toEqual([expect.stringMatching(/^staging\/\d{13}-[0-9a-f-]{36}$/)]);
  });

  it("sweeps abandoned files", async () => {
    api.objects.set(`staging/1700000000000-${messageId}`, 10);
    const { uploads, path } = await staged();
    expect(await uploads.sweepAbandoned()).toBe(1);
    expect([...api.objects.keys()]).toEqual([path]);
  });

  it("reads claims from a submitted form and passes plain forms through", async () => {
    const legacy = [new File(["x"], "old.txt")];
    expect(await withStagedAttachments(new FormData(), owner, legacy)).toEqual({ status: "ok", files: legacy });

    const { slot } = await staged();
    const form = new FormData();
    form.append(stagedAttachmentsField, slot.claim);
    expect(await withStagedAttachments(form, owner, [])).toMatchObject({
      status: "ok",
      files: [{ name: "My photo.HEIC", size: 7_000_000 }],
    });
    form.append(stagedAttachmentsField, new File(["x"], "sneaky.txt"));
    expect(await withStagedAttachments(form, owner, [])).toMatchObject({ status: "invalid" });
  });
});
