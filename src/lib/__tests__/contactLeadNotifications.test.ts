import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.fn();
vi.mock("resend", () => ({
  Resend: vi.fn(function Resend() {
    return { emails: { send } };
  }),
}));

import {
  sendContactLeadNotifications,
  type ContactLeadNotificationData,
} from "@/lib/notifications";

const lead: ContactLeadNotificationData = {
  name: "Jane",
  email: "jane@example.com",
  subject: "Web app",
  message: "I need a booking site.",
  qualification: null,
};

describe("sendContactLeadNotifications", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    send.mockReset().mockResolvedValue({ data: { id: "email-1" } });
    fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.test/webhook");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("emails Kyle a lead alert with the client as reply-to", async () => {
    await sendContactLeadNotifications(lead);

    expect(send).toHaveBeenCalledTimes(1);
    const email = send.mock.calls[0][0];
    expect(email.subject).toBe("New lead: Jane — Web app");
    expect(email.replyTo).toBe("jane@example.com");
    expect(email.text).toContain("I need a booking site.");
  });

  it("posts the lead to Discord", async () => {
    await sendContactLeadNotifications(lead);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://discord.test/webhook");
    const { embeds } = JSON.parse(init.body);
    expect(embeds[0].title).toBe("📩 UNQUALIFIED contact-form lead");
    expect(embeds[0].fields).toContainEqual({
      name: "Email",
      value: "jane@example.com",
      inline: true,
    });
  });

  it("still posts to Discord when the email fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    send.mockRejectedValue(new Error("Resend down"));

    await sendContactLeadNotifications(lead);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
