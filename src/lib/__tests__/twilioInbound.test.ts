import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ClientTextResult } from "@/lib/ticketDesk/desk";
import { createTestDesk } from "@/lib/ticketDesk/testing";
import type { TwilioConfig } from "@/lib/twilio";
import { handleInboundSms, type InboundSmsDeps } from "@/lib/twilioInbound";

const url = "https://www.kygrsolutions.com/api/twilio/sms";
const config: TwilioConfig = {
  accountSid: "AC123",
  authToken: "token",
  messagingServiceSid: "MG123",
  businessNumber: "+14785550000",
  kylePersonalPhone: "+14785550199",
  smsMode: "disabled",
};

function form(overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    MessageSid: "SM123",
    From: "+14785550101",
    To: "+14785550000",
    Body: "Form is broken",
    NumMedia: "0",
    ...overrides,
  }).toString();
}

function sign(rawBody: string, authToken = config.authToken) {
  const params = new URLSearchParams(rawBody);
  const data = [...params.keys()].sort().reduce((acc, key) => acc + key + params.get(key), url);
  return createHmac("sha1", authToken).update(data).digest("base64");
}

function deps(result: ClientTextResult = { status: "duplicate" }) {
  const receiveClientText = vi.fn(async () => result);
  const receiveKylePhoneText = vi.fn(async () => ({ status: "duplicate" as const }));
  const value: InboundSmsDeps = { config, url, receiveClientText, receiveKylePhoneText };
  return { value, receiveClientText };
}

describe("handleInboundSms", () => {
  it("rejects an invalid signature before handing anything to the desk", async () => {
    const { value, receiveClientText } = deps();
    const rawBody = form();

    const result = await handleInboundSms({ rawBody, signature: sign(rawBody, "wrong") }, value);

    expect(result.status).toBe(403);
    expect(receiveClientText).not.toHaveBeenCalled();
  });

  it("rejects a missing signature", async () => {
    const { value, receiveClientText } = deps();

    const result = await handleInboundSms({ rawBody: form(), signature: null }, value);

    expect(result.status).toBe(403);
    expect(receiveClientText).not.toHaveBeenCalled();
  });

  it("is unavailable when Twilio isn't configured", async () => {
    const { value, receiveClientText } = deps();
    const rawBody = form();

    const result = await handleInboundSms(
      { rawBody, signature: sign(rawBody) },
      { ...value, config: null },
    );

    expect(result.status).toBe(503);
    expect(receiveClientText).not.toHaveBeenCalled();
  });

  it("hands a signed client text to the desk", async () => {
    const { value, receiveClientText } = deps({
      status: "pending",
      organizationId: "org-1",
      conversationMessageId: "cm-1",
    });
    const rawBody = form({ NumMedia: "2" });

    const result = await handleInboundSms({ rawBody, signature: sign(rawBody) }, value);

    expect(result).toEqual({ status: 200, outcome: "pending" });
    expect(receiveClientText).toHaveBeenCalledWith({
      from: "+14785550101",
      to: "+14785550000",
      body: "Form is broken",
      providerMessageId: "SM123",
      mediaCount: 2,
    });
  });

  it("auto-answers a text from Kyle's personal number once, never as a client text", async () => {
    const world = createTestDesk({ kylePersonalPhone: config.kylePersonalPhone });
    world.store.addOrganization({ id: "org-1", name: "Acme", memberEmails: ["jane@acme.com"] });
    // Even if Kyle's number were saved as a client contact, it never opens a Ticket.
    world.store.addContactPhone({
      organizationId: "org-1",
      contactName: "Kyle",
      phoneE164: config.kylePersonalPhone!,
    });
    const value: InboundSmsDeps = {
      config,
      url,
      receiveClientText: (input) => world.desk.receiveClientText(input),
      receiveKylePhoneText: (input) => world.desk.receiveKylePhoneText(input),
    };
    const rawBody = form({ From: "(478) 555-0199", Body: "Sounds good", MessageSid: "SMkyle" });

    const result = await handleInboundSms({ rawBody, signature: sign(rawBody) }, value);
    const replay = await handleInboundSms({ rawBody, signature: sign(rawBody) }, value);

    expect(result).toEqual({ status: 200, outcome: "kyle_auto_answered" });
    expect(replay).toEqual({ status: 200, outcome: "kyle_duplicate" });
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.conversationMessages).toEqual([]);
    expect(world.sms.sent).toEqual([
      { to: config.kylePersonalPhone, body: expect.stringContaining("/admin/inbox") },
    ]);
  });

  it("turns a text from an unknown number into an Unmatched text and alerts Kyle", async () => {
    const world = createTestDesk({ kylePersonalPhone: config.kylePersonalPhone });
    const value: InboundSmsDeps = {
      config,
      url,
      receiveClientText: (input) => world.desk.receiveClientText(input),
      receiveKylePhoneText: (input) => world.desk.receiveKylePhoneText(input),
    };
    const rawBody = form({ From: "(478) 555-0999", Body: "Do you build websites?" });

    const result = await handleInboundSms({ rawBody, signature: sign(rawBody) }, value);

    expect(result).toEqual({ status: 200, outcome: "unmatched" });
    expect(world.store.tickets.size).toBe(0);
    expect(world.store.unmatchedTexts).toEqual([
      expect.objectContaining({ fromNumber: "+14785550999", body: "Do you build websites?", outcome: "pending" }),
    ]);
    expect(world.sms.sent.map((message) => message.to)).toEqual([config.kylePersonalPhone]);
  });

  it("answers 200 to a signed request with no sender or message ID, doing nothing", async () => {
    const { value, receiveClientText } = deps();
    const rawBody = form({ MessageSid: "" });

    const result = await handleInboundSms({ rawBody, signature: sign(rawBody) }, value);

    expect(result).toEqual({ status: 200, outcome: "malformed" });
    expect(receiveClientText).not.toHaveBeenCalled();
  });
});
