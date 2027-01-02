import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestDesk, testBusinessNumber, testKylePhone } from "@/lib/ticketDesk/testing";
import type { TwilioConfig } from "@/lib/twilio";
import { handleInboundSms } from "@/lib/twilioInbound";

const url = "https://kygrsolutions.test/api/twilio/sms";
const accountSid = `AC${"0".repeat(32)}`;
const config: TwilioConfig = {
  accountSid,
  authToken: "token",
  messagingServiceSid: `MG${"0".repeat(32)}`,
  businessNumber: testBusinessNumber,
  kylePersonalPhone: testKylePhone,
  smsMode: "disabled",
};
const janePhone = "+14785550101";
const stranger = "+14785550999";

// sms_consents_keyword_matches_consent (20261202160000_sms_consents.sql).
const STOP_FAMILY = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"];
const START_FAMILY = ["START", "YES", "UNSTOP"];

let sid = 0;
let minute = 0;

/**
 * Twilio's incoming-message webhook form. `OptOutType` (STOP, START or
 * HELP) is present only when Advanced Opt-Out matched a keyword:
 * https://www.twilio.com/docs/messaging/twiml and
 * https://www.twilio.com/docs/messaging/tutorials/advanced-opt-out
 */
function webhook(body: string, overrides: Record<string, string> = {}) {
  sid += 1;
  const messageSid = `SM${String(sid).padStart(32, "0")}`;
  return new URLSearchParams({
    MessageSid: messageSid,
    SmsMessageSid: messageSid,
    SmsSid: messageSid,
    AccountSid: accountSid,
    MessagingServiceSid: `MG${"0".repeat(32)}`,
    From: janePhone,
    To: testBusinessNumber,
    Body: body,
    NumMedia: "0",
    NumSegments: "1",
    SmsStatus: "received",
    ApiVersion: "2010-04-01",
    ...overrides,
  }).toString();
}

function sign(rawBody: string) {
  const params = new URLSearchParams(rawBody);
  const data = [...params.keys()].sort().reduce((acc, key) => acc + key + params.get(key), url);
  return createHmac("sha1", config.authToken).update(data).digest("base64");
}

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ id: "org-1", name: "Acme", memberEmails: ["jane@acme.com"] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane Doe", phoneE164: janePhone });

  /** Deliver one webhook a minute after the last, so STOP and START never tie. */
  async function deliver(rawBody: string) {
    minute += 1;
    world.clock.set(new Date(Date.UTC(2027, 0, 2, 15, minute)).toISOString());
    const result = await handleInboundSms(
      { rawBody, signature: sign(rawBody) },
      {
        config,
        url,
        receiveClientText: (input) => world.desk.receiveClientText(input),
        receiveKylePhoneText: (input) => world.desk.receiveKylePhoneText(input),
      },
    );
    return result.outcome;
  }

  const consents = () => world.store.smsConsents.map((row) => [row.keyword, row.consent]);
  const inbox = () => world.store.conversationFor("org-1").map((entry) => entry.body);
  return { ...world, deliver, consents, inbox };
}

const flagged = { OptOutType: "START" };
const withAndWithout = (type: string): Record<string, string>[] => [{}, { OptOutType: type }];

describe("a one-word Yes from a number that isn't opted out", () => {
  it.each([
    ["without OptOutType", {}],
    ["with OptOutType=START", flagged],
  ])("becomes a Pending text %s, alerts Kyle and records no consent", async (_, extra) => {
    const { store, sms, deliver, consents, inbox } = setup();

    expect(await deliver(webhook(" Yes ", extra))).toBe("pending");

    expect(inbox()).toEqual(["Yes"]);
    expect(consents()).toEqual([]);
    expect(store.relayAlerts).toHaveLength(1);
    expect(sms.sent).toEqual([{ to: testKylePhone, body: expect.stringContaining("Yes") }]);
  });

  it.each([
    ["without OptOutType", {}],
    ["with OptOutType=START", flagged],
  ])("joins the client's Open Ticket %s", async (_, extra) => {
    const { store, sms, deliver, consents } = setup();
    const ticket = store.seedTextTicket({ organizationId: "org-1", fromNumber: janePhone });

    expect(await deliver(webhook("YES", extra))).toBe("joined");

    expect(store.messagesFor(ticket.id).map((message) => message.body)).toEqual(["YES"]);
    expect(consents()).toEqual([]);
    expect(sms.sent.map((message) => message.to)).toEqual([testKylePhone]);
  });

  it.each([
    ["without OptOutType", {}],
    ["with OptOutType=START", flagged],
  ])("becomes an Unmatched text from an unknown number %s", async (_, extra) => {
    const { store, sms, deliver, consents } = setup();

    expect(await deliver(webhook("yes", { From: stranger, ...extra }))).toBe("unmatched");

    expect(store.unmatchedTexts).toEqual([expect.objectContaining({ fromNumber: stranger, body: "yes" })]);
    expect(consents()).toEqual([]);
    expect(sms.sent.map((message) => message.to)).toEqual([testKylePhone]);
  });
});

describe("a one-word Yes from an opted-out number", () => {
  it("records the opt-in when Twilio treated it as one", async () => {
    const { store, sms, deliver, consents, inbox } = setup();
    await deliver(webhook("STOP", { OptOutType: "STOP" }));

    expect(await deliver(webhook("Yes", flagged))).toBe("carrier_keyword");

    expect(consents()).toEqual([["STOP", false], ["YES", true]]);
    expect(await store.isTextOptedOut(janePhone)).toBe(false);
    expect(inbox()).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("stays opted out and reaches Kyle when OptOutType is absent", async () => {
    const { store, sms, deliver, consents, inbox } = setup();
    await deliver(webhook("STOP", { OptOutType: "STOP" }));

    expect(await deliver(webhook("Yes"))).toBe("pending");

    expect(consents()).toEqual([["STOP", false]]);
    expect(await store.isTextOptedOut(janePhone)).toBe(true);
    expect(inbox()).toEqual(["Yes"]);
    expect(sms.sent.map((message) => message.to)).toEqual([testKylePhone]);
  });

  it("writes nothing when the opt-out lookup fails, so the retry decides", async () => {
    const { store, deliver, consents, inbox } = setup();
    await deliver(webhook("STOP", { OptOutType: "STOP" }));
    const yes = webhook("Yes", flagged);

    store.failOptOutLookup = true;
    await expect(deliver(yes)).rejects.toThrow();
    expect(inbox()).toEqual([]);

    store.failOptOutLookup = false;
    expect(await deliver(yes)).toBe("carrier_keyword");
    expect(consents()).toEqual([["STOP", false], ["YES", true]]);
  });
});

describe("a retried Yes webhook", () => {
  it.each([janePhone, stranger])("that opted %s back in isn't delivered on the retry", async (from) => {
    const { store, sms, deliver, consents } = setup();
    await deliver(webhook("STOP", { From: from, OptOutType: "STOP" }));
    const yes = webhook("Yes", { From: from, ...flagged });

    expect(await deliver(yes)).toBe("carrier_keyword");
    expect(await deliver(yes)).toBe("duplicate");

    expect(consents()).toEqual([["STOP", false], ["YES", true]]);
    expect(store.conversationMessages).toEqual([]);
    expect(store.unmatchedTexts).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("that was delivered doesn't clear a later STOP on the retry", async () => {
    const { store, sms, deliver, consents, inbox } = setup();
    const yes = webhook("Yes", flagged);

    expect(await deliver(yes)).toBe("pending");
    expect(await deliver(yes)).toBe("duplicate");
    await deliver(webhook("STOP", { OptOutType: "STOP" }));
    expect(await deliver(yes)).toBe("duplicate");

    expect(consents()).toEqual([["STOP", false]]);
    expect(await store.isTextOptedOut(janePhone)).toBe(true);
    expect(inbox()).toEqual(["Yes"]);
    expect(sms.sent).toHaveLength(1);
  });
});

describe("Twilio's OptOutType", () => {
  it.each(STOP_FAMILY)("keeps %s an opt-out, with or without it", async (word) => {
    for (const extra of withAndWithout("STOP")) {
      const { deliver, consents, inbox } = setup();
      expect(await deliver(webhook(word.toLowerCase(), extra))).toBe("carrier_keyword");
      expect(consents()).toEqual([[word, false]]);
      expect(inbox()).toEqual([]);
    }
  });

  it.each(["HELP", "INFO"])("keeps %s a help keyword, with or without it", async (word) => {
    for (const extra of withAndWithout("HELP")) {
      const { deliver, consents, inbox } = setup();
      expect(await deliver(webhook(word, extra))).toBe("carrier_keyword");
      expect(consents()).toEqual([]);
      expect(inbox()).toEqual([]);
    }
  });

  it.each(["START", "UNSTOP"])("keeps %s an opt-in, with or without it", async (word) => {
    for (const extra of withAndWithout("START")) {
      const { deliver, consents, inbox } = setup();
      expect(await deliver(webhook(word, extra))).toBe("carrier_keyword");
      expect(consents()).toEqual([[word, true]]);
      expect(inbox()).toEqual([]);
    }
  });

  it("records custom keywords under the STOP or START the consent record accepts", async () => {
    const { store, deliver, consents, inbox } = setup();

    expect(await deliver(webhook("arret", { OptOutType: "STOP" }))).toBe("carrier_keyword");
    expect(await store.isTextOptedOut(janePhone)).toBe(true);
    expect(await deliver(webhook("resume", flagged))).toBe("carrier_keyword");
    expect(await store.isTextOptedOut(janePhone)).toBe(false);
    expect(await deliver(webhook("aide", { OptOutType: "HELP" }))).toBe("carrier_keyword");

    expect(consents()).toEqual([["STOP", false], ["START", true]]);
    for (const [word, consent] of consents()) {
      expect(consent ? START_FAMILY : STOP_FAMILY).toContain(word);
    }
    expect(inbox()).toEqual([]);
  });

  it("honors STOP on a text with media, and on Yes or a help word", async () => {
    const { deliver, consents, inbox } = setup();

    await deliver(webhook("cancel", { OptOutType: "STOP", NumMedia: "1" }));
    await deliver(webhook("yes", { OptOutType: "STOP" }));
    await deliver(webhook("info", { OptOutType: "STOP" }));

    expect(consents()).toEqual([["CANCEL", false], ["STOP", false], ["STOP", false]]);
    expect(inbox()).toEqual([]);
  });

  it("never lets a conflicting value undo a STOP-family or HELP-family word", async () => {
    const { deliver, consents } = setup();

    expect(await deliver(webhook("cancel", flagged))).toBe("carrier_keyword");
    expect(await deliver(webhook("info", flagged))).toBe("carrier_keyword");

    expect(consents()).toEqual([["CANCEL", false]]);
  });

  it("treats a value it doesn't know as absent", async () => {
    const { deliver, consents, inbox } = setup();

    expect(await deliver(webhook("hello", { OptOutType: "OTHER" }))).toBe("pending");
    expect(await deliver(webhook("stop", { OptOutType: "OTHER" }))).toBe("carrier_keyword");

    expect(consents()).toEqual([["STOP", false]]);
    expect(inbox()).toEqual(["hello"]);
  });
});

describe("keywords from Kyle's phone", () => {
  const From = testKylePhone;

  it.each([false, true])("STOP and START still work (OptOutType sent: %s)", async (withType) => {
    const { store, sms, deliver, consents } = setup();

    await deliver(webhook("STOP", withType ? { From, OptOutType: "STOP" } : { From }));
    expect(await store.isTextOptedOut(From)).toBe(true);
    await deliver(webhook("START", withType ? { From, ...flagged } : { From }));
    expect(await store.isTextOptedOut(From)).toBe(false);

    expect(consents()).toEqual([["STOP", false], ["START", true]]);
    expect(sms.sent).toEqual([]);
  });

  it("honors OptOutType and follows the same Yes rule", async () => {
    const { store, sms, deliver, consents } = setup();

    expect(await deliver(webhook("arret", { From, OptOutType: "STOP" }))).toBe("kyle_carrier_keyword");
    const yes = webhook("yes", { From, ...flagged });
    expect(await deliver(yes)).toBe("kyle_carrier_keyword");
    expect(await deliver(yes)).toBe("kyle_duplicate");
    expect(await store.isTextOptedOut(From)).toBe(false);
    expect(sms.sent).toEqual([]);

    expect(await deliver(webhook("yes", { From }))).toBe("kyle_auto_answered");
    expect(consents()).toEqual([["STOP", false], ["YES", true]]);
  });
});
