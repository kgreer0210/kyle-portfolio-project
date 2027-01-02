import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createTestDesk as CreateTestDesk } from "@/lib/ticketDesk/testing";

type Row = Record<string, unknown>;

interface FakeAttachment {
  id: string;
  filename?: string;
  size: number;
  content_type: string;
  content_disposition: "inline" | "attachment";
  content_id?: string;
  download_url: string;
  expires_at: string;
}

const world = vi.hoisted(() => ({
  desk: null as unknown,
  tables: {} as Record<string, Row[]>,
  failingTable: null as string | null,
  email: {} as Record<string, unknown>,
  attachments: [] as FakeAttachment[],
  listFails: false,
  files: new Map<string, Uint8Array<ArrayBuffer>>(),
  getOptions: [] as unknown[],
}));

vi.mock("resend", () => ({
  Resend: vi.fn(function Resend() {
    return {
      webhooks: { verify: ({ payload }: { payload: string }) => JSON.parse(payload) },
      emails: {
        receiving: {
          get: async (_id: string, options?: unknown) => {
            world.getOptions.push(options);
            return { data: world.email, error: null };
          },
          attachments: {
            list: async () =>
              world.listFails
                ? { data: null, error: { name: "application_error", statusCode: 500, message: "boom" } }
                : { data: { object: "list", has_more: false, data: world.attachments }, error: null },
          },
        },
      },
    };
  }),
}));

vi.mock("@/lib/supabase", () => ({
  createAdminSupabaseClient: () => ({
    from(table: string) {
      let rows = world.tables[table] ?? [];
      const query = {
        select: () => query,
        eq(column: string, value: unknown) {
          rows = rows.filter((row) => row[column] === value);
          return query;
        },
        maybeSingle: async () =>
          world.failingTable === table
            ? { data: null, error: { code: "57014", message: "timeout for jane@acme.test" } }
            : { data: rows[0] ?? null, error: null },
      };
      return query;
    },
  }),
}));

vi.mock("@/lib/ticketDesk/production", () => ({ createProductionTicketDesk: () => world.desk }));

import { POST } from "@/app/api/email/inbound/route";
import { buildReplyAddress } from "@/lib/inboundEmail";
import { createTestDesk, testKylePhone, testSiteUrl } from "@/lib/ticketDesk/testing";

const config = { domain: "reply.example.com", secret: "test-secret" };
const ticketId = "0b8a3a5e-2f61-4c6e-9d0a-6b1b8c1f0e11";
let fakes: ReturnType<typeof CreateTestDesk>;
let saved: File[];

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PDF = ascii("%PDF-1.7");
const HEIC = [0, 0, 0, 24, ...ascii("ftypheic"), 0, 0, 0, 0, ...ascii("mif1heic")];

/** An attachment in the shape Resend's list-attachments API documents. */
function attach(overrides: Partial<FakeAttachment> & { bytes?: number[] } = {}) {
  const { bytes = JPEG, ...rest } = overrides;
  const id = `att-${world.attachments.length + 1}`;
  const size = rest.size ?? 50_000;
  const attachment: FakeAttachment = {
    id,
    filename: `${id}.jpg`,
    size,
    content_type: "image/jpeg",
    content_disposition: "attachment",
    download_url: `https://cdn.resend.app/email/attachments/${id}?signature=sig`,
    expires_at: "2026-12-01T13:00:00.000Z",
    ...rest,
  };
  const content = new Uint8Array(Math.min(size, 60_000));
  content.set(bytes);
  world.files.set(attachment.download_url, content);
  world.attachments.push(attachment);
  return attachment;
}

async function deliver(overrides: Record<string, unknown> = {}) {
  const response = await POST(
    new NextRequest("https://kygrsolutions.test/api/email/inbound", {
      method: "POST",
      body: JSON.stringify({
        type: "email.received",
        created_at: "2026-12-01T12:00:00.000Z",
        data: {
          email_id: "56761188-7520-42d8-8898-ff6fc54ce618",
          created_at: "2026-12-01T12:00:00.000Z",
          from: "jane@acme.test",
          to: [buildReplyAddress(ticketId, config)],
          bcc: [],
          cc: [],
          received_for: [],
          message_id: "<111-222-333@email.example.com>",
          subject: "Re: New reply on ticket",
          attachments: [],
          ...overrides,
        },
      }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const alerts = () => fakes.sms.sent.filter((text) => text.to === testKylePhone).map((text) => text.body);
const messages = () => fakes.store.messagesFor(ticketId);

beforeEach(() => {
  vi.stubEnv("INBOUND_REPLY_DOMAIN", config.domain);
  vi.stubEnv("INBOUND_REPLY_SECRET", config.secret);
  vi.stubEnv("RESEND_WEBHOOK_SECRET", "whsec_test");
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("CRM_ADMIN_EMAILS", "");
  vi.stubEnv("CONTACT_EMAIL", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string) => {
    const content = world.files.get(url);
    return content ? new Response(content) : new Response("nope", { status: 503 });
  });

  fakes = createTestDesk();
  world.desk = fakes.desk;
  saved = [];
  const attachFiles = fakes.store.attachFiles.bind(fakes.store);
  fakes.store.attachFiles = async (input) => {
    saved.push(...input.files);
    return attachFiles(input);
  };
  fakes.store.addOrganization({ id: "org-1", name: "Acme", memberEmails: ["jane@acme.test"] });
  fakes.store.seedTicket({ id: ticketId, organizationId: "org-1", status: "waiting_on_client" });

  world.tables = {
    profiles: [
      { id: "user-1", email: "jane@acme.test", role: "client", status: "active" },
      { id: "user-2", email: "sam@other.test", role: "client", status: "active" },
      { id: "admin-1", email: "kyle@kygr.test", role: "admin", status: "active" },
    ],
    organization_members: [{ id: "m-1", user_id: "user-1", organization_id: "org-1" }],
  };
  world.failingTable = null;
  world.listFails = false;
  world.attachments = [];
  world.files = new Map();
  world.getOptions = [];
  world.email = {
    object: "email",
    text: "The form is still broken.",
    html: null,
    html_format: "cid",
    headers: { from: "Jane <jane@acme.test>", "mime-version": "1.0" },
    authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
    attachments: [],
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("transient failures", () => {
  it.each(["profiles", "organization_members"])("answers 500 when the %s lookup fails, then saves the retry", async (table) => {
    world.failingTable = table;
    expect((await deliver()).status).toBe(500);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("jane@acme.test");
    expect(alerts()).toEqual([]);

    world.failingTable = null;
    expect((await deliver()).body).toMatchObject({ ok: true, status: "posted" });
  });

  it("answers 500 when the attachment list fails", async () => {
    world.listFails = true;
    expect((await deliver()).status).toBe(500);
    expect(messages()).toEqual([]);
  });

  it("answers 500 when an attachment download fails", async () => {
    attach();
    world.files.clear();
    expect((await deliver()).status).toBe(500);
    expect(messages()).toEqual([]);
  });
});

describe("attachments", () => {
  it("accepts a reply with only attachments", async () => {
    world.email.text = "\n\nOn Mon, Sep 14, 2026 at 9:00 AM KYGR <x@y.test> wrote:\n> old";
    attach();
    attach({ filename: "quote.pdf", content_type: "application/pdf", bytes: PDF });

    expect((await deliver()).body).toEqual({ ok: true, status: "posted", ticketId, attachments: 2 });
    expect(messages()).toMatchObject([{ body: "[2 attachments received]", channel: "email" }]);
    expect(saved.map((file) => file.name)).toEqual(["att-1.jpg", "quote.pdf"]);
  });

  it("accepts an inline photo from an iPhone", async () => {
    world.email.text = null;
    world.email.html = '<div><img src="cid:mf_1"></div><blockquote type="cite">old</blockquote>';
    attach({ filename: "image0.jpeg", content_disposition: "inline", content_id: "mf_1" });

    expect((await deliver()).body).toMatchObject({ ok: true, attachments: 1 });
    expect(messages()[0].body).toBe("[1 attachment received]");
    expect(world.getOptions[0]).toEqual({ html_format: "cid" });
  });

  it("stores HEIC photos as HEIC, judged by their bytes", async () => {
    attach({ filename: "IMG_1.HEIC", content_type: "application/octet-stream", bytes: HEIC });
    attach({ filename: "IMG_2.heic", content_type: "image/heic", bytes: JPEG });
    attach({ filename: "fake.heic", content_type: "image/heic", bytes: ascii("<html>") });

    await deliver();
    expect(saved.map((file) => file.type)).toEqual(["image/heic", "image/jpeg", "application/octet-stream"]);
  });

  it("quietly leaves out signature icons and images from the quoted history", async () => {
    world.email.html =
      '<div>See this <img src="cid:new@x"></div><div class="gmail_quote"><img src="cid:old@x"></div>';
    attach({ filename: "new.png", content_type: "image/png", bytes: PNG, content_disposition: "inline", content_id: "new@x" });
    attach({ filename: "old.png", content_type: "image/png", bytes: PNG, content_disposition: "inline", content_id: "<old@x>" });
    attach({ filename: "logo.png", content_type: "image/png", bytes: PNG, content_disposition: "inline", size: 3000 });

    expect((await deliver()).body).toEqual({ ok: true, status: "posted", ticketId, attachments: 1 });
    expect(saved.map((file) => file.name)).toEqual(["new.png"]);
    expect(alerts()).toHaveLength(1);
  });

  it("keeps the limits and tells Kyle once what was left out", async () => {
    attach({ content_disposition: "inline", filename: "inline.jpg" });
    attach({ size: 11 * 1024 * 1024 });
    for (let i = 0; i < 5; i += 1) attach();

    expect((await deliver()).body).toEqual({
      ok: true,
      status: "posted",
      ticketId,
      attachments: 5,
      attachmentsSkipped: 2,
    });
    expect(saved.map((file) => file.name)).not.toContain("inline.jpg");
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]).toContain("2 email attachments not saved");

    expect((await deliver()).body).toMatchObject({ status: "duplicate" });
    expect(alerts()).toHaveLength(2);
  });

  it("refuses an attachment-only reply whose files are all too large, and tells Kyle", async () => {
    world.email.text = "";
    attach({ size: 11 * 1024 * 1024 });

    expect(await deliver()).toEqual({
      status: 200,
      body: { ok: false, status: "rejected", ticketId, reason: "invalid_attachments" },
    });
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain("Email reply not saved");
  });
});

describe("alerting Kyle about a refused reply", () => {
  it.each([
    ["stranger@gmail.test", "unknown_sender"],
    ["sam@other.test", "sender_not_member"],
    ["kyle@kygr.test", "admin_sender"],
  ])("alerts once for %s, and emails no one", async (from, reason) => {
    expect((await deliver({ from })).body).toEqual({ ok: false, status: "ignored", reason });
    await deliver({ from });

    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain("Acme] Email reply not saved");
    expect(alerts()[0]).toContain(from);
    expect(alerts()[0].endsWith(`${testSiteUrl}/admin/tickets/${ticketId}`)).toBe(true);
    expect(fakes.store.relayAlerts).toHaveLength(1);
    expect(fakes.mailer.sent).toEqual([]);
    expect(messages()).toEqual([]);
  });

  it("alerts about a member's empty reply", async () => {
    world.email.text = "> only quoted";
    expect((await deliver()).body).toMatchObject({ reason: "empty_body" });
    expect(alerts()).toHaveLength(1);
  });

  it("answers 500 when the alert fails, and sends it on the retry", async () => {
    fakes.sms.failing = true;
    expect((await deliver({ from: "stranger@gmail.test" })).status).toBe(500);
    fakes.sms.failing = false;
    expect((await deliver({ from: "stranger@gmail.test" })).status).toBe(200);
    expect(alerts()).toHaveLength(1);
  });

  it("stays quiet for invalid addresses and missing Tickets", async () => {
    await deliver({ to: ["info@reply.example.com"] });
    await deliver({ to: [buildReplyAddress("11111111-2222-4333-8444-555555555555", config)] });
    expect(alerts()).toEqual([]);
  });

  it.each<Record<string, string>>([
    { "auto-submitted": "auto-replied" },
    { "Auto-Submitted": "auto-generated" },
    { "x-autoreply": "yes" },
    { precedence: "bulk" },
    { "list-unsubscribe": "<mailto:leave@list.test>" },
    { "content-type": "multipart/report; report-type=delivery-status" },
  ])("stays quiet for an auto-reply %o", async (headers) => {
    world.email.headers = headers;
    await deliver({ from: "stranger@gmail.test" });
    expect(alerts()).toEqual([]);
  });

  it("stays quiet for out-of-office subjects, bounces and failed DMARC", async () => {
    await deliver({ from: "stranger@gmail.test", subject: "Automatic reply: New reply on ticket" });
    await deliver({ from: "mailer-daemon@googlemail.com" });
    world.email.authentication = { spf: "fail", dkim: "gray", dmarc: "fail" };
    await deliver({ from: "kyle@kygr.test" });
    expect(alerts()).toEqual([]);
  });

  it("doesn't post a member's auto-reply that has only attachments", async () => {
    world.email.text = "";
    world.email.headers = { "auto-submitted": "auto-replied" };
    attach();
    expect((await deliver()).body).toMatchObject({ ok: false, reason: "empty_body" });
    expect(alerts()).toEqual([]);
  });
});
