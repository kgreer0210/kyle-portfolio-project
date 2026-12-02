import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn(async () => ({ data: { id: "email-1" }, error: null })));

vi.mock("resend", () => ({
  Resend: vi.fn(function Resend() {
    return { emails: { send } };
  }),
}));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: vi.fn() }));

import { sendTicketDoneEmail } from "@/lib/crm-notifications";

const done = { to: ["jane@acme.com"], ticketId: "ticket-1", title: "Swap the hero image" };

function lastEmail() {
  const calls = send.mock.calls as unknown as Array<[{ html: string; text: string; replyTo?: string }]>;
  return calls.at(-1)![0];
}

describe("Done email", () => {
  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    send.mockClear();
  });

  it("promises that replying reopens the ticket when inbound email is on", async () => {
    vi.stubEnv("INBOUND_REPLY_DOMAIN", "reply.example.com");
    vi.stubEnv("INBOUND_REPLY_SECRET", "secret");

    await sendTicketDoneEmail(done);

    const email = lastEmail();
    expect(email.replyTo).toBeTruthy();
    expect(email.html).toContain("Reply to this email and the ticket reopens.");
    expect(email.text).toContain("Reply to this email and the ticket reopens.");
  });

  it("points to the portal instead when inbound email is off", async () => {
    vi.stubEnv("INBOUND_REPLY_DOMAIN", "");
    vi.stubEnv("INBOUND_REPLY_SECRET", "");

    await sendTicketDoneEmail(done);

    const email = lastEmail();
    expect(email.replyTo).toBeUndefined();
    for (const body of [email.html, email.text]) {
      expect(body).not.toContain("Reply to this email and the ticket reopens.");
      expect(body).toContain("Reply on the ticket in the portal and it reopens.");
    }
  });
});
