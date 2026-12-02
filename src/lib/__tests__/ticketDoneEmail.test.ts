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

describe("ticket email diagnostics", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    send.mockClear();
  });

  it("logs no subject, recipient or provider message when a send fails", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    send.mockResolvedValueOnce({
      data: null,
      error: { name: "validation_error", message: "Invalid `to`: jane@acme.com", statusCode: 422 },
    } as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await sendTicketDoneEmail({ ...done, title: "Call me at 478-555-0101" });

    expect(error).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain("jane@acme.com");
    expect(logged).not.toContain("478-555-0101");
    expect(logged).not.toContain("Invalid");
    expect(error.mock.calls[0][1]).toEqual({ operation: "ticket_done", code: "validation_error", status: 422 });
  });

  it("logs only the operation when the API key is missing", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await sendTicketDoneEmail({ ...done, title: "Call me at 478-555-0101" });

    expect(JSON.stringify(warn.mock.calls)).not.toContain("478-555-0101");
    expect(warn.mock.calls[0][1]).toEqual({ operation: "ticket_done" });
  });
});
