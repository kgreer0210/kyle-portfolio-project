import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
  uploaded: [] as string[],
  signed: [] as string[],
  buckets: [] as string[],
}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => ({
    storage: {
      from: (bucket: string) => {
        storage.buckets.push(bucket);
        return {
          upload: (path: string) => {
            storage.uploaded.push(path);
            return Promise.resolve({ data: { path }, error: null });
          },
          createSignedUrl: (path: string) => {
            storage.signed.push(path);
            return Promise.resolve({ data: { signedUrl: `https://files/${path}` }, error: null });
          },
        };
      },
    },
    from: () => ({
      insert: (row: Record<string, unknown>) => ({
        select: () => ({
          single: () => Promise.resolve({ data: { id: "att-1", ...row }, error: null }),
        }),
      }),
    }),
  }),
}));

import { createSignedAttachmentUrls, uploadTicketAttachments } from "@/lib/ticket-attachments";

const org = "11111111-1111-4111-8111-111111111111";
const ticket = "22222222-2222-4222-8222-222222222222";
const message = "33333333-3333-4333-8333-333333333333";
const other = "44444444-4444-4444-8444-444444444444";
const folder = `${org}/${ticket}`;

function sign(storagePath: string, messageId: string | null = null) {
  return createSignedAttachmentUrls(
    [{ id: "att-1", storage_path: storagePath, file_name: "secret-name.png", message_id: messageId }],
    { organizationId: org, ticketId: ticket },
  ).then(([signed]) => signed.signedUrl);
}

let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  storage.uploaded = [];
  storage.signed = [];
  storage.buckets = [];
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => logged.mockRestore());

describe("createSignedAttachmentUrls", () => {
  it.each([
    ["a Ticket's own file", undefined, "shot.png"],
    ["a reply's file", message, "Invoice (final) #2..v3_ü.PDF"],
    ["a file with an odd name", message, "../../..\\x?y#z%2e"],
    ["a file with no name", undefined, ""],
  ])("signs the path the upload wrote for %s", async (_label, messageId, name) => {
    const [created] = await uploadTicketAttachments({
      organizationId: org,
      ticketId: ticket,
      uploadedBy: "user-1",
      visibility: "public",
      files: [new File(["x"], name, { type: "image/png" })],
      messageId,
    });

    expect(await sign(created.storage_path, messageId ?? null)).toBe(`https://files/${storage.uploaded[0]}`);
    expect(storage.buckets.every((bucket) => bucket === "ticket-attachments")).toBe(true);
  });

  it.each([
    ["another Ticket's folder", `${org}/${other}/root/a.png`, null],
    ["another organization's folder", `${other}/${ticket}/root/a.png`, null],
    ["a folder that only starts like this Ticket's", `${folder}0/root/a.png`, null],
    ["another message's folder", `${folder}/${other}/a.png`, message],
    ["a message's folder on a Ticket-level row", `${folder}/${message}/a.png`, null],
    ["the root folder on a reply's row", `${folder}/root/a.png`, message],
    ["traversal", `${folder}/root/../../../${other}/${other}/root/a.png`, null],
    ["traversal to another bucket", `${folder}/root/../../../../bank-documents/a.pdf`, null],
    ["a parent segment", `${folder}/root/..`, null],
    ["a current segment", `${folder}/root/.`, null],
    ["encoded traversal", `${folder}/root/%2e%2e%2f%2e%2e%2fa.png`, null],
    ["encoded dots", `${folder}/root/%2e%2e`, null],
    ["backslashes", `${folder}/root/..\\..\\a.png`, null],
    ["a query string", `${folder}/root/a.png?x=1`, null],
    ["a fragment", `${folder}/root/a.png#x`, null],
    ["a trailing newline", `${folder}/root/a.png\n`, null],
    ["a nested folder", `${folder}/root/x/a.png`, null],
    ["a leading slash", `/${folder}/root/a.png`, null],
    ["an empty file name", `${folder}/root/`, null],
    ["a path outside any folder", "a.png", null],
  ])("refuses %s", async (_label, path, messageId) => {
    expect(await sign(path, messageId)).toBeNull();
    expect(storage.signed).toEqual([]);
    const output = JSON.stringify(logged.mock.calls);
    expect(output).not.toContain("secret-name");
    expect(output).not.toContain(org);
  });

  it("still signs the other files when one is refused", async () => {
    const signed = await createSignedAttachmentUrls(
      [
        { id: "bad", storage_path: `${org}/${other}/root/a.png`, file_name: "a.png", message_id: null },
        { id: "good", storage_path: `${folder}/root/b.png`, file_name: "b.png", message_id: null },
      ],
      { organizationId: org, ticketId: ticket },
    );
    expect(signed.map((row) => row.signedUrl)).toEqual([null, `https://files/${folder}/root/b.png`]);
  });
});
