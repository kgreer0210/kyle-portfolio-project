import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ClientTextResult } from "@/lib/ticketDesk/desk";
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

function deps(result: ClientTextResult = { status: "unknown_number" }) {
  const receiveClientText = vi.fn(async () => result);
  const runAfter = vi.fn();
  const value: InboundSmsDeps = { config, url, receiveClientText, runAfter };
  return { value, receiveClientText, runAfter };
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

  it("hands a signed client text to the desk and runs the follow-up later", async () => {
    const followUp = vi.fn(async () => {});
    const { value, receiveClientText, runAfter } = deps({
      status: "opened",
      ticket: { id: "ticket-1", number: 1 } as never,
      followUp,
    });
    const rawBody = form({ NumMedia: "2" });

    const result = await handleInboundSms({ rawBody, signature: sign(rawBody) }, value);

    expect(result).toEqual({ status: 200, outcome: "opened" });
    expect(receiveClientText).toHaveBeenCalledWith({
      from: "+14785550101",
      body: "Form is broken",
      providerMessageId: "SM123",
      mediaCount: 2,
    });
    expect(runAfter).toHaveBeenCalledWith(followUp);
  });

  it("ignores texts from Kyle's personal number for now", async () => {
    const { value, receiveClientText } = deps();
    const rawBody = form({ From: "+14785550199" });

    const result = await handleInboundSms({ rawBody, signature: sign(rawBody) }, value);

    expect(result).toEqual({ status: 200, outcome: "personal_number" });
    expect(receiveClientText).not.toHaveBeenCalled();
  });

  it("answers 200 to a signed request with no sender or message ID, doing nothing", async () => {
    const { value, receiveClientText } = deps();
    const rawBody = form({ MessageSid: "" });

    const result = await handleInboundSms({ rawBody, signature: sign(rawBody) }, value);

    expect(result).toEqual({ status: 200, outcome: "malformed" });
    expect(receiveClientText).not.toHaveBeenCalled();
  });
});
