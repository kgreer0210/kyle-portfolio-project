import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn(async () => ({ data: { id: "email-1" }, error: null })));

vi.mock("resend", () => ({
  Resend: vi.fn(function Resend() {
    return { emails: { send } };
  }),
}));
vi.mock("@/lib/supabase", () => ({ createAdminSupabaseClient: vi.fn() }));

import { createAdminSupabaseClient } from "@/lib/supabase";
import {
  listClientContactEmails,
  sendTicketDoneEmail,
  sendTicketReplyEmail,
} from "@/lib/crm-notifications";

const done = {
  to: ["jane@acme.com"],
  audience: "portal" as const,
  ticketId: "ticket-1",
  title: "Swap the hero image",
};
const reply = { ...done, body: "Swapped it." };
const directContact = "To reply, text me at (478) 777-5799 or email me at kylegreer@kygrsolutions.com.";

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

describe("emails to a contact with no portal account", () => {
  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    // Inbound email on: portal members would be invited to reply.
    vi.stubEnv("INBOUND_REPLY_DOMAIN", "reply.example.com");
    vi.stubEnv("INBOUND_REPLY_SECRET", "secret");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    send.mockClear();
  });

  it("sends the Done notice with no reply address or reply invitation, and how to reach Kyle", async () => {
    await sendTicketDoneEmail({ ...done, audience: "direct" });

    const email = lastEmail();
    expect(email.replyTo).toBeUndefined();
    for (const body of [email.html, email.text]) {
      expect(body).not.toMatch(/reply to this email|reply directly|portal/i);
      expect(body).toContain("(478) 777-5799");
      expect(body).toContain("kylegreer@kygrsolutions.com");
    }
  });

  it("sends a reply with no reply address or reply invitation, and how to reach Kyle", async () => {
    await sendTicketReplyEmail({ ...reply, audience: "direct" });

    const email = lastEmail();
    expect(email.replyTo).toBeUndefined();
    for (const body of [email.html, email.text]) {
      expect(body).not.toMatch(/reply to this email|reply directly|portal/i);
      expect(body).toContain("Swapped it.");
    }
    expect(email.text).toContain(directContact);
  });

  it("keeps the signed reply address and invitation for portal members", async () => {
    await sendTicketReplyEmail(reply);

    const email = lastEmail();
    expect(email.replyTo).toBeTruthy();
    expect(email.text).toContain("You can reply directly to this email");
    expect(email.text).not.toContain(directContact);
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

    // It throws (content-free) so the desk can retry a follow-up's email.
    const thrown = await sendTicketDoneEmail({ ...done, title: "Call me at 478-555-0101" }).catch(
      (failure: unknown) => failure,
    );
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).toBe("ticket_done failed");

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

describe("client email recipients", () => {
  function mockDatabase(
    members: Array<{ email: string; status: string }>,
    primaryContactEmail: string | null,
  ) {
    const query = (result: unknown) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => result,
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve),
      };
      return chain;
    };
    vi.mocked(createAdminSupabaseClient).mockReturnValue({
      from: (table: string) =>
        table === "organization_members"
          ? query({ data: members.map((profiles) => ({ profiles })), error: null })
          : query({ data: { primary_contact_email: primaryContactEmail }, error: null }),
    } as never);
  }

  it("lists active portal members apart from contacts who can't reply by email", async () => {
    mockDatabase(
      [
        { email: "jane@acme.com", status: "active" },
        { email: "former@acme.com", status: "disabled" },
      ],
      "owner@acme.com",
    );

    expect(await listClientContactEmails("org-1")).toEqual({
      portalMembers: ["jane@acme.com"],
      directContacts: ["former@acme.com", "owner@acme.com"],
    });
  });

  it("treats a primary contact that is a member's address as that member, ignoring case", async () => {
    mockDatabase([{ email: "jane@acme.com", status: "active" }], "Jane@Acme.com");

    expect(await listClientContactEmails("org-1")).toEqual({
      portalMembers: ["jane@acme.com"],
      directContacts: [],
    });
  });
});
