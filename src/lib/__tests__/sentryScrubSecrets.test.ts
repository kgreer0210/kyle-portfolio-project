import {
  consoleIntegration,
  createStackParser,
  createTransport,
  getCurrentScope,
  setCurrentClient,
  startSpan,
} from "@sentry/core";
import { ServerRuntimeClient } from "@sentry/core/server";
import { describe, expect, it } from "vitest";
import {
  MAX_SCRUBBED_LENGTH,
  redactTextUncapped,
  scrubBreadcrumb,
  scrubEnvelopeHeader,
  scrubEvent,
  scrubSpan,
  scrubText,
  sentryPrivacyIntegration,
  sentryPrivacyOptions,
} from "@/lib/sentryScrub";
import { SENTRY_DSN, prepareTunnelEnvelope } from "@/lib/sentryTunnel";

// Synthetic data only.
const EMAIL = "visitor.name+tag@example.co.uk";
const HOOK_ID = "123456789012345678";
const HOOK_TOKEN = "Synthetic_Webhook-Token0123456789abcdef";
const HOOK_PATH = `/api/webhooks/${HOOK_ID}/${HOOK_TOKEN}`;
const HOOK_URL = `https://discord.com${HOOK_PATH}`;
const VISITOR_TEXT = "synthetic visitor message";

function repeatTo(unit: string, length: number): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

function expectClean(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of [EMAIL, "visitor.name", HOOK_TOKEN, VISITOR_TEXT]) {
    expect(text, secret).not.toContain(secret);
  }
}

describe("secret path segments", () => {
  it.each([
    [HOOK_URL, "https://discord.com/api/webhooks/[Filtered]"],
    [HOOK_PATH, "/api/webhooks/[Filtered]"],
    [`POST ${HOOK_URL}?wait=true`, "POST https://discord.com/api/webhooks/[Filtered]"],
    [`https://canary.discordapp.com/api/v10/webhooks/${HOOK_ID}/${HOOK_TOKEN}/slack`, "https://canary.discordapp.com/api/v10/webhooks/[Filtered]"],
    [`failed "${HOOK_URL}" twice`, 'failed "https://discord.com/api/webhooks/[Filtered]" twice'],
    [`/API/Webhooks/${HOOK_ID}/${HOOK_TOKEN}`, "/API/Webhooks/[Filtered]"],
  ])("redacts %s", (input, expected) => {
    expect(scrubText(input)).toBe(expected);
    expect(scrubText(expected)).toBe(expected);
  });

  it("redacts them in spans, breadcrumbs and the sampling context", () => {
    const span = scrubSpan({
      name: `POST ${HOOK_URL}`,
      attributes: {
        "url.full": { value: HOOK_URL, type: "string" },
        "url.path": HOOK_PATH,
        "http.target": HOOK_PATH,
      },
    });
    const crumb = scrubBreadcrumb({ category: "http", data: { url: HOOK_URL, method: "POST" } });
    const header = { dsn: SENTRY_DSN, trace: { transaction: `POST ${HOOK_URL}` } };
    scrubEnvelopeHeader([header]);
    expectClean([span, crumb, header]);
    expect(header.dsn).toBe(SENTRY_DSN);
  });
});

describe("email addresses", () => {
  it.each([
    [EMAIL, "[Filtered]"],
    [`Sent to ${EMAIL}.`, "Sent to [Filtered]."],
    ["Key (email)=(Jane@Example.COM) already exists.", "Key (email)=([Filtered]) already exists."],
    ["Jane <jane@example.com>, 'bob@example.org'", "Jane <[Filtered]>, '[Filtered]'"],
    ["o'brien@example.com", "[Filtered]"],
    ["mailto:jane@example.com", "mailto:[Filtered]"],
    ["email=jane@example.com&x=1", "email=[Filtered]&x=1"],
    ["4785550123@example.com", "[Filtered]"],
    ["josé@exämple.de", "[Filtered]"],
    ["/contacts/jane@example.com/edit", "/contacts/[Filtered]/edit"],
    ["https://api.resend.com/contacts/jane%40example.com", "https://api.resend.com/contacts/[Filtered]"],
    ["t+0b9a3c1e-5d2f-4a6b-8c7d-9e0f1a2b3c4d.0123456789abcdef@reply.example.com", "[Filtered]"],
  ])("redacts %s", (input, expected) => {
    expect(scrubText(input)).toBe(expected);
  });

  it.each([
    SENTRY_DSN,
    `Invalid Dsn: ${SENTRY_DSN}`,
    "https://public@o0.ingest.sentry.io/0",
    "Cannot find module '@sentry/core'",
    "next@16.5.3 and @sentry/nextjs@11.29.0 and pkg@1.2.3-beta.1",
    "app@1.0.0-rc.2",
    "/images/logo@2x.png",
    "handler@https://www.kygrsolutions.com/_next/static/chunks/app.js:1:200",
    "global code@[native code]",
    "meet @ noon, user@intranet, @handle, a@b.c",
    "GET /api/twilio/sms",
    "/admin/clients/0b9a3c1e-5d2f-4a6b-8c7d-9e0f1a2b3c4d",
    "100%40 done",
  ])("leaves %s alone", (input) => {
    expect(scrubText(input)).toBe(input);
  });

  it("redacts them everywhere in an event", () => {
    const event = scrubEvent({
      release: "kygr@1.2.3",
      message: `to ${EMAIL}`,
      user: { id: EMAIL },
      exception: { values: [{ value: `No user ${EMAIL}` }] },
      request: { url: `https://www.kygrsolutions.com/u/${EMAIL}` },
      extra: { to: [EMAIL] },
      tags: { to: EMAIL },
    });
    expectClean(event);
    expect(event.release).toBe("kygr@1.2.3");
  });

  it("never leaves part of an address at a cut", () => {
    const address = `${"L".repeat(64)}@${"d".repeat(60)}.${"e".repeat(60)}.${"f".repeat(60)}.example`;
    for (let offset = 200; offset < 600; offset += 7) {
      const prefix = `/x?${"q".repeat(2000)} `;
      const input = `${prefix}${repeatTo("w", MAX_SCRUBBED_LENGTH + offset - prefix.length)} ${address} ${repeatTo("w", 2000)}`;
      expect(scrubText(input)).not.toContain("LLL");
    }
  });
});

describe("console breadcrumbs", () => {
  it("drops the arguments and keeps only the leading label", () => {
    const crumb = scrubBreadcrumb({
      category: "console",
      level: "error",
      message: `Lookup failed: { details: '${VISITOR_TEXT}' }`,
      data: { arguments: ["Lookup failed:", { details: VISITOR_TEXT }], logger: "console" },
    });
    expect(crumb).toEqual({
      category: "console",
      level: "error",
      message: "Lookup failed:",
      data: { logger: "console" },
    });
    expect(scrubBreadcrumb(structuredClone(crumb))).toEqual(crumb);
  });

  it.each([[[new Error(VISITOR_TEXT)]], [[]], [VISITOR_TEXT], [{ 0: VISITOR_TEXT }]])(
    "filters the message when there is no leading label (%j)",
    (args) => {
      const crumb = scrubBreadcrumb({
        category: "console",
        message: VISITOR_TEXT,
        data: { arguments: args, logger: "console" },
      });
      expect(crumb).toEqual({ category: "console", message: "[Filtered]", data: { logger: "console" } });
    },
  );

  it("still redacts the label", () => {
    const crumb = scrubBreadcrumb({
      category: "console",
      message: `to ${EMAIL}`,
      data: { arguments: [`to ${EMAIL}`], logger: "console" },
    });
    expect(crumb.message).toBe("to [Filtered]");
  });
});

describe("delivery paths", () => {
  it("scrubs an unscrubbed envelope posted to the tunnel and keeps the DSN", () => {
    const event = {
      message: EMAIL,
      breadcrumbs: [
        { category: "console", message: `x ${VISITOR_TEXT}`, data: { arguments: ["x", VISITOR_TEXT], logger: "console" } },
        { category: "fetch", data: { url: HOOK_URL } },
      ],
    };
    const body = `${JSON.stringify({ dsn: SENTRY_DSN, trace: { transaction: EMAIL } })}\n{"type":"event"}\n${JSON.stringify(event)}\n`;
    const prepared = prepareTunnelEnvelope(new TextEncoder().encode(body));
    if (!prepared.ok) throw new Error("envelope rejected");
    const text = new TextDecoder().decode(prepared.body);
    expectClean(text);
    expect(JSON.parse(text.split("\n")[0]).dsn).toBe(SENTRY_DSN);
  });

  it("keeps them out of what the real SDK sends", async () => {
    const sent: string[] = [];
    const client = new ServerRuntimeClient({
      dsn: SENTRY_DSN,
      tracesSampleRate: 1,
      stackParser: createStackParser(),
      integrations: [consoleIntegration(), sentryPrivacyIntegration()],
      transport: (options) =>
        createTransport(options, async (request) => {
          sent.push(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body));
          return { statusCode: 200 };
        }),
      ...sentryPrivacyOptions,
    });
    setCurrentClient(client);
    client.init();

    console.debug("Synthetic lookup failed:", new Error(VISITOR_TEXT), { details: VISITOR_TEXT });
    startSpan({ name: `POST ${HOOK_URL}`, attributes: { "url.full": HOOK_URL, "url.path": HOOK_PATH } }, () => {
      getCurrentScope().captureException(new Error(`No account for ${EMAIL}`));
    });
    await client.flush(2000);
    await client.close();

    const payload = sent.join("\n");
    expect(payload).toContain("Synthetic lookup failed:");
    expect(payload).toContain("No account for [Filtered]");
    expect(payload).toContain("/api/webhooks/[Filtered]");
    expectClean(payload);
  });
});

describe("cost of the new rules", () => {
  it.each([
    "a@",
    "@",
    "a@b.",
    "a@b.1",
    "a%40",
    "%40b.c1",
    "a'b",
    "a.b-c",
    "://a@b",
    "/api/webhooks/",
    "/api/v1/webhooks",
    "/api/webhooks/x ",
    "a@b.cc.",
  ])("redacts %j repeated over 200 KB quickly", (unit) => {
    for (const input of [repeatTo(unit, 200_000), `a@${repeatTo(unit, 200_000)}`, `${repeatTo(unit, 200_000)}@`]) {
      const start = performance.now();
      redactTextUncapped(input);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
