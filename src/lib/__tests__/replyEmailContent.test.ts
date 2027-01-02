import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn(async () => ({ data: { id: "email-1" }, error: null })));

vi.mock("resend", () => ({
  Resend: vi.fn(function Resend() {
    return { emails: { send } };
  }),
}));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: vi.fn() }));

import { sendTicketReplyEmail } from "@/lib/crm-notifications";
import { resendMailer } from "@/lib/ticketDesk/production";
import { createTestDesk } from "@/lib/ticketDesk/testing";

const reply = {
  to: ["jane@acme.com"],
  audience: "direct" as const,
  ticketId: "ticket-1",
  title: "Swap the hero image",
  body: "Swapped it.",
};

function lastEmail() {
  const calls = send.mock.calls as unknown as Array<
    [{ html: string; text: string; replyTo?: string; attachments?: unknown }]
  >;
  return calls.at(-1)![0];
}

beforeEach(() => {
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("INBOUND_REPLY_DOMAIN", "reply.example.com");
  vi.stubEnv("INBOUND_REPLY_SECRET", "secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
  send.mockClear();
});

describe("reply email content", () => {
  it("sends a direct contact the whole reply", async () => {
    const body = `${"a".repeat(4980)} and the very end.`;
    await sendTicketReplyEmail({ ...reply, body });
    expect(lastEmail().text).toContain(body);
    expect(lastEmail().html).toContain(body);
  });

  it.each(["direct", "portal"] as const)("keeps line breaks in the escaped HTML for %s contacts", async (audience) => {
    await sendTicketReplyEmail({ ...reply, audience, body: "Hi <b>Jane</b>\r\n\r\nDone & live\nThanks\rBye" });
    expect(lastEmail().html).toContain("Hi &lt;b&gt;Jane&lt;/b&gt;<br><br>Done &amp; live<br>Thanks<br>Bye");
  });

  it("names the attachments for a direct contact, with no link or reply address", async () => {
    await sendTicketReplyEmail({ ...reply, attachmentNames: ["quote.pdf", "<img src=x>.png"] });
    const email = lastEmail();
    expect(email.text).toContain("This reply has 2 attachments");
    expect(email.text).toContain("- quote.pdf\n- <img src=x>.png");
    expect(email.html).toContain("This reply has 2 attachments");
    expect(email.html).toContain("<li>quote.pdf</li><li>&lt;img src=x&gt;.png</li>");
    expect(email.replyTo).toBeUndefined();
    expect(email.attachments).toBeUndefined();
    for (const body of [email.html, email.text]) {
      expect(body).not.toMatch(/https?:|reply to this email|reply directly|portal/i);
    }
  });

  it("names the attachments for a portal member and points to the portal", async () => {
    await sendTicketReplyEmail({ ...reply, audience: "portal", attachmentNames: ["quote.pdf"] });
    const email = lastEmail();
    for (const body of [email.html, email.text]) {
      expect(body).toContain("This reply has 1 attachment. Open the ticket in the portal to view it:");
      expect(body).toContain("quote.pdf");
      expect(body.indexOf("quote.pdf")).toBeLessThan(body.indexOf("View and reply in the portal"));
    }
    expect(email.html.match(/href=/g)).toHaveLength(1);
    expect(email.attachments).toBeUndefined();
  });

  it("keeps each file name on one line and caps its length", async () => {
    await sendTicketReplyEmail({ ...reply, attachmentNames: ["one\n\ntwo.pdf", "x".repeat(1000)] });
    expect(lastEmail().text).toContain("- one two.pdf\n");
    expect(lastEmail().text).not.toContain("x".repeat(300));
  });

  it.each(["direct", "portal"] as const)("says nothing about attachments without any (%s)", async (audience) => {
    await sendTicketReplyEmail({ ...reply, audience, attachmentNames: [] });
    expect(lastEmail().text).not.toMatch(/attachment/i);
    expect(lastEmail().html).not.toMatch(/attachment/i);
  });

  it("carries the desk's attachment names through the Resend mailer", async () => {
    const world = createTestDesk();
    world.store.addOrganization({ id: "org-1", name: "Acme", billingType: "monthly_plan", memberEmails: [] });
    const ticket = world.store.seedTicket({ organizationId: "org-1", channel: "portal" });
    await resendMailer.send({
      kind: "reply",
      to: reply.to,
      audience: "direct",
      ticket,
      authorEmail: "kyle@example.com",
      body: reply.body,
      attachmentNames: ["quote.pdf"],
    });
    expect(lastEmail().text).toContain("quote.pdf");
  });
});
