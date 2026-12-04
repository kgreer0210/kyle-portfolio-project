import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createTwilioSmsGateway,
  getTwilioConfig,
  verifyTwilioSignature,
  type TwilioConfig,
} from "@/lib/twilio";

// Twilio's documented example (twilio.com/docs/usage/security).
const docsUrl = "https://mycompany.com/myapp.php?foo=1&bar=2";
const docsParams = new URLSearchParams({
  CallSid: "CA1234567890ABCDE",
  Caller: "+12349013030",
  Digits: "1234",
  From: "+12349013030",
  To: "+18005551212",
});
const docsToken = "12345";
const docsSignature = "0/KCTR6DLpKmkAf8muzZqo1nDgQ=";

function sign(authToken: string, url: string, params: URLSearchParams) {
  const data = [...params.keys()]
    .sort()
    .reduce((acc, key) => acc + key + params.get(key), url);
  return createHmac("sha1", authToken).update(data).digest("base64");
}

describe("verifyTwilioSignature", () => {
  it("accepts Twilio's documented example", () => {
    expect(verifyTwilioSignature(docsToken, docsSignature, docsUrl, docsParams)).toBe(true);
  });

  it("accepts an inbound SMS signed with the auth token", () => {
    const url = "https://www.kygrsolutions.com/api/twilio/sms";
    const params = new URLSearchParams({
      MessageSid: "SM123",
      From: "+14785550101",
      To: "+14785550000",
      Body: "Form is broken",
      NumMedia: "0",
    });
    expect(verifyTwilioSignature("secret", sign("secret", url, params), url, params)).toBe(true);
  });

  it("rejects a missing or malformed signature", () => {
    expect(verifyTwilioSignature(docsToken, null, docsUrl, docsParams)).toBe(false);
    expect(verifyTwilioSignature(docsToken, "", docsUrl, docsParams)).toBe(false);
    expect(verifyTwilioSignature(docsToken, "not-base64!!", docsUrl, docsParams)).toBe(false);
  });

  it("rejects a tampered body, a different URL or the wrong token", () => {
    const tampered = new URLSearchParams(docsParams);
    tampered.set("Digits", "9999");
    expect(verifyTwilioSignature(docsToken, docsSignature, docsUrl, tampered)).toBe(false);
    expect(
      verifyTwilioSignature(docsToken, docsSignature, "https://evil.example/myapp.php?foo=1&bar=2", docsParams),
    ).toBe(false);
    expect(verifyTwilioSignature("wrong", docsSignature, docsUrl, docsParams)).toBe(false);
  });

  it("does not throw on a signature of the wrong length", () => {
    expect(() => verifyTwilioSignature(docsToken, "AAAA", docsUrl, docsParams)).not.toThrow();
    expect(verifyTwilioSignature(docsToken, "AAAA", docsUrl, docsParams)).toBe(false);
  });

  it("rejects everything when no auth token is configured", () => {
    expect(verifyTwilioSignature("", docsSignature, docsUrl, docsParams)).toBe(false);
  });
});

describe("getTwilioConfig", () => {
  const env = {
    TWILIO_ACCOUNT_SID: "AC123",
    TWILIO_AUTH_TOKEN: "token",
    TWILIO_MESSAGING_SERVICE_SID: "MG123",
    TWILIO_BUSINESS_NUMBER: "(478) 555-0000",
    KYLE_PERSONAL_PHONE: "+1 478 555 0199",
  };

  it("reads numbers as E.164 and defaults the gateway to disabled", () => {
    expect(getTwilioConfig(env)).toEqual({
      accountSid: "AC123",
      authToken: "token",
      messagingServiceSid: "MG123",
      businessNumber: "+14785550000",
      kylePersonalPhone: "+14785550199",
      smsMode: "disabled",
    });
  });

  it("sends live only when SMS_GATEWAY_MODE is live", () => {
    expect(getTwilioConfig({ ...env, SMS_GATEWAY_MODE: "live" })?.smsMode).toBe("live");
    expect(getTwilioConfig({ ...env, SMS_GATEWAY_MODE: "LIVE " })?.smsMode).toBe("live");
    expect(getTwilioConfig({ ...env, SMS_GATEWAY_MODE: "yes" })?.smsMode).toBe("disabled");
  });

  it("is null without the auth token, since webhooks can't be verified", () => {
    expect(getTwilioConfig({ ...env, TWILIO_AUTH_TOKEN: "" })).toBeNull();
  });
});

describe("createTwilioSmsGateway", () => {
  const config: TwilioConfig = {
    accountSid: "AC123",
    authToken: "token",
    messagingServiceSid: "MG123",
    businessNumber: "+14785550000",
    kylePersonalPhone: "+14785550199",
    smsMode: "disabled",
  };

  it("logs instead of sending in disabled mode", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const result = await createTwilioSmsGateway(config, fetchImpl).send({
      to: "+14785550101",
      body: "Got it",
    });

    expect(result).toEqual({ providerMessageId: null });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalled();
    // Logs never name the recipient, even in part.
    const logged = info.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toMatch(/0101|4785/);
    info.mockRestore();
  });

  it("sends through the Messaging Service in live mode", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ sid: "SMout1" }));

    const result = await createTwilioSmsGateway({ ...config, smsMode: "live" }, fetchImpl).send({
      to: "+14785550101",
      body: "Got it",
    });

    expect(result).toEqual({ providerMessageId: "SMout1" });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
    const form = new URLSearchParams(String(init?.body));
    expect(Object.fromEntries(form)).toEqual({
      MessagingServiceSid: "MG123",
      From: "+14785550000",
      To: "+14785550101",
      Body: "Got it",
    });
  });

  it("asks for delivery status callbacks when the desk gives a StatusCallback URL", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ sid: "SMout2" }));

    await createTwilioSmsGateway({ ...config, smsMode: "live" }, fetchImpl).send({
      to: "+14785550101",
      body: "Got it",
      statusCallbackUrl: "https://www.kygrsolutions.com/api/twilio/status",
    });

    const form = new URLSearchParams(String(fetchImpl.mock.calls[0][1]?.body));
    expect(form.get("StatusCallback")).toBe("https://www.kygrsolutions.com/api/twilio/status");
  });

  it("sends nothing in live mode without a Business number, so no pool number is used", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const result = await createTwilioSmsGateway(
      { ...config, smsMode: "live", businessNumber: null },
      fetchImpl,
    ).send({ to: "+14785550101", body: "Got it" });

    expect(result).toEqual({ providerMessageId: null });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    info.mockRestore();
  });

  it("reports a 2xx answer with no usable MessageSid as an unknown outcome, never as not sent", async () => {
    const { providerOutcomeUncertain } = await import("@/lib/ticketDesk/rules");
    const answers: Array<() => Response> = [
      () => new Response("not json", { status: 201 }),
      () => Response.json({ status: "queued" }, { status: 201 }),
      () => Response.json({ sid: 42 }, { status: 201 }),
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(Object.assign(new Error("aborted"), { name: "TimeoutError" }));
            },
          }),
          { status: 201 },
        ),
    ];
    for (const answer of answers) {
      const fetchImpl = vi.fn<typeof fetch>(async () => answer());
      const error = await createTwilioSmsGateway({ ...config, smsMode: "live" }, fetchImpl)
        .send({ to: "+14785550101", body: "Got it" })
        .then(
          () => null,
          (caught: unknown) => caught,
        );
      expect(error).not.toBeNull();
      // Twilio took it: it may have gone out, so the desk keeps the claim.
      expect(providerOutcomeUncertain(error)).toBe(true);
    }
  });

  it("throws with only the status and Twilio's error code, never the response body", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json(
        {
          code: 21610,
          message: "Attempt to send to unsubscribed recipient +14785550101: Got it",
          more_info: "https://www.twilio.com/docs/errors/21610",
        },
        { status: 400 },
      ),
    );
    const sending = createTwilioSmsGateway({ ...config, smsMode: "live" }, fetchImpl).send({
      to: "+14785550101",
      body: "Got it",
    });
    await expect(sending).rejects.toMatchObject({ operation: "twilio send", status: 400, code: "21610" });
    const error = await sending.catch((caught: unknown) => caught);
    expect(JSON.stringify({ ...(error as object), message: (error as Error).message })).not.toMatch(
      /4785550101|Got it/,
    );
  });
});
