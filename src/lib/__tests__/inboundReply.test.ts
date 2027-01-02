import { describe, expect, it, vi } from "vitest";
import { buildReplyAddress } from "@/lib/inboundEmail";
import { handleInboundEmail, inboundWebhookAnswer, type InboundDeps } from "@/lib/inboundReply";
import type { ReplyResult } from "@/lib/ticketDesk/desk";
import { createInMemoryTicketStore } from "@/lib/ticketDesk/testing";

const config = { domain: "reply.kygrsolutions.com", secret: "test-secret" };
const ticketId = "0b8a3a5e-2f61-4c6e-9d0a-6b1b8c1f0e11";
const ticket = createInMemoryTicketStore().seedTicket({
  id: ticketId,
  organizationId: "org-1",
  organizationName: "Acme",
  title: "Form broken",
  status: "waiting_on_client",
});
const client = { id: "user-1", email: "jane@acme.com", role: "client" as const };

function deps(overrides: Partial<InboundDeps> = {}): InboundDeps {
  return {
    getTicket: vi.fn(async () => ticket),
    findProfileByEmail: vi.fn(async () => client),
    isOrganizationMember: vi.fn(async () => true),
    getEmailContent: vi.fn(async () => ({
      text: "It works now!\n\nOn Mon, Sep 14 KYGR wrote:\n> old",
      html: null,
    })),
    listAttachments: vi.fn(async () => []),
    downloadAttachment: vi.fn(async (info) => new File(["x"], info.filename || "file")),
    postReply: vi.fn(
      async (): Promise<ReplyResult> => ({ status: "posted", messageId: "m-1", attachmentsFailed: false }),
    ),
    alertKyle: vi.fn(async () => true),
    ...overrides,
  };
}

const event = {
  email_id: "email-1",
  from: "Jane Doe <jane@acme.com>",
  to: [buildReplyAddress(ticketId, config)],
  cc: [],
  received_for: [],
  message_id: "<abc@mail.gmail.com>",
};

describe("handleInboundEmail", () => {
  it("posts the stripped reply from an org member", async () => {
    const d = deps();
    const outcome = await handleInboundEmail(event, config, d);
    expect(outcome).toEqual({ status: "posted", ticketId, attachments: 0 });
    expect(d.postReply).toHaveBeenCalledWith({
      ticket,
      author: client,
      body: "It works now!",
      files: [],
      externalMessageId: "<abc@mail.gmail.com>",
    });
  });

  it("ignores mail without a valid reply address before any lookups", async () => {
    const d = deps();
    const outcome = await handleInboundEmail({ ...event, to: ["t+nope@reply.kygrsolutions.com"] }, config, d);
    expect(outcome).toEqual({ status: "ignored", reason: "no_reply_address" });
    expect(d.getTicket).not.toHaveBeenCalled();
  });

  it("rejects unknown senders and non-members without posting", async () => {
    const unknown = deps({ findProfileByEmail: vi.fn(async () => null) });
    expect(await handleInboundEmail(event, config, unknown)).toEqual({
      status: "ignored",
      reason: "unknown_sender",
    });

    const outsider = deps({ isOrganizationMember: vi.fn(async () => false) });
    expect(await handleInboundEmail(event, config, outsider)).toEqual({
      status: "ignored",
      reason: "sender_not_member",
    });
    expect(outsider.postReply).not.toHaveBeenCalled();
    expect(unknown.postReply).not.toHaveBeenCalled();
  });

  it("refuses admins before checking org membership", async () => {
    const d = deps({
      findProfileByEmail: vi.fn(async () => ({ id: "admin-1", email: "kyle@kygr.com", role: "admin" as const })),
      isOrganizationMember: vi.fn(async () => true),
    });
    expect(await handleInboundEmail(event, config, d)).toEqual({ status: "ignored", reason: "admin_sender" });
    expect(d.isOrganizationMember).not.toHaveBeenCalled();
    expect(d.postReply).not.toHaveBeenCalled();
  });

  it("ignores replies with no new text, falling back to HTML when text is empty", async () => {
    const quotedOnly = deps({ getEmailContent: vi.fn(async () => ({ text: "> only quoted", html: null })) });
    expect(await handleInboundEmail(event, config, quotedOnly)).toEqual({
      status: "ignored",
      reason: "empty_body",
    });

    const htmlOnly = deps({ getEmailContent: vi.fn(async () => ({ text: "", html: "<p>From HTML</p>" })) });
    await handleInboundEmail(event, config, htmlOnly);
    expect(htmlOnly.postReply).toHaveBeenCalledWith(expect.objectContaining({ body: "From HTML" }));
  });

  it("keeps real attachments within limits and skips small inline images", async () => {
    const attachment = (name: string, overrides = {}) => ({
      filename: name,
      content_type: "image/png",
      content_disposition: "attachment",
      size: 1000,
      download_url: `https://files/${name}`,
      ...overrides,
    });
    const d = deps({
      listAttachments: vi.fn(async () => [
        attachment("inline.png", { content_disposition: "inline" }),
        attachment("huge.zip", { size: 50 * 1024 * 1024 }),
        ...["a", "b", "c", "d", "e", "f"].map((n) => attachment(`${n}.png`)),
      ]),
    });
    const outcome = await handleInboundEmail(event, config, d);
    expect(outcome).toEqual({ status: "posted", ticketId, attachments: 5, attachmentsSkipped: 2 });
    expect(d.downloadAttachment).toHaveBeenCalledTimes(5);
  });

  it("reports duplicates from webhook retries", async () => {
    const d = deps({ postReply: vi.fn(async (): Promise<ReplyResult> => ({ status: "duplicate", messageId: "m-1" })) });
    expect(await handleInboundEmail(event, config, d)).toEqual({ status: "duplicate", ticketId });
  });

  const withFiles = {
    listAttachments: vi.fn(async () => [
      {
        filename: "shot.png",
        content_type: "image/png",
        content_disposition: "attachment",
        size: 1000,
        download_url: "https://files/shot.png",
      },
    ]),
  };

  it("reports a desk rejection as rejected, never as posted", async () => {
    const d = deps({
      ...withFiles,
      postReply: vi.fn(
        async (): Promise<ReplyResult> => ({ status: "invalid_attachments", error: "shot.png is too large" }),
      ),
    });
    const outcome = await handleInboundEmail(event, config, d);
    expect(outcome).toEqual({ status: "rejected", ticketId, reason: "invalid_attachments" });
    expect(inboundWebhookAnswer(outcome)).toEqual({
      status: 200,
      body: { ok: false, status: "rejected", ticketId, reason: "invalid_attachments" },
      warning: "rejected:invalid_attachments",
    });
  });

  it("reports a Ticket the desk can't find as ignored", async () => {
    const d = deps({ postReply: vi.fn(async (): Promise<ReplyResult> => ({ status: "not_found" })) });
    const outcome = await handleInboundEmail(event, config, d);
    expect(outcome).toEqual({ status: "ignored", reason: "ticket_not_found" });
    expect(inboundWebhookAnswer(outcome).body.ok).toBe(false);
  });

  it("counts no attachments when their upload failed after the reply committed", async () => {
    const d = deps({
      ...withFiles,
      postReply: vi.fn(
        async (): Promise<ReplyResult> => ({ status: "posted", messageId: "m-1", attachmentsFailed: true }),
      ),
    });
    const outcome = await handleInboundEmail(event, config, d);
    expect(outcome).toEqual({ status: "posted", ticketId, attachments: 0, attachmentsFailed: true });
    expect(inboundWebhookAnswer(outcome)).toMatchObject({
      status: 200,
      body: { ok: true, attachments: 0 },
      warning: "attachments_failed",
    });
  });

  it("answers ok for a posted reply and a duplicate", async () => {
    expect(inboundWebhookAnswer({ status: "posted", ticketId, attachments: 1 })).toEqual({
      status: 200,
      body: { ok: true, status: "posted", ticketId, attachments: 1 },
      warning: null,
    });
    expect(inboundWebhookAnswer({ status: "duplicate", ticketId }).body.ok).toBe(true);
  });

  it("logs a failed attachment download without its URL, filename or message", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const d = deps({
      ...withFiles,
      downloadAttachment: vi.fn(async () => {
        throw new Error("GET https://files/shot.png?token=secret for jane@acme.com failed");
      }),
    });
    await expect(handleInboundEmail(event, config, d)).rejects.toThrow("downloadInboundAttachment failed");
    expect(d.postReply).not.toHaveBeenCalled();
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain("secret");
    expect(logged).not.toContain("jane@acme.com");
    expect(logged).not.toContain("shot.png");
    expect(error.mock.calls[0][1]).toEqual({ name: "Error" });
    error.mockRestore();
  });
});
