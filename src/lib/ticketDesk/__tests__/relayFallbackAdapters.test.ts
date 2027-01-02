import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS_EMAIL } from "@/data/contact";
import { createRelayFallback } from "@/lib/relayFallback";
import { createSupabaseTicketStore } from "@/lib/ticketDesk/production";
import { providerOutcomeUncertain } from "@/lib/ticketDesk/rules";

const alert = {
  key: "relay-client_message-m1",
  subject: "New client message",
  text: "[#12 Acme] <b>hi</b>\n⚠ urgent",
  url: "https://kygrsolutions.test/admin/tickets/t1",
};

const fetchMock = vi.fn<typeof fetch>();
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function lastRequest() {
  const [url, init] = fetchMock.mock.calls.at(-1)!;
  return { url: String(url), init: init!, headers: new Headers(init!.headers), body: JSON.parse(String(init!.body)) };
}

const failure = (promise: Promise<void>) => promise.then(() => null, (error: unknown) => error);

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("CONTACT_EMAIL", "kyle@example.com");
  vi.stubEnv("CRM_ADMIN_EMAILS", "admin@example.com");
  vi.stubEnv("DISCORD_WEBHOOK_URL", "https://discord.test/api/webhooks/1/abc");
  vi.stubEnv("INBOUND_REPLY_DOMAIN", "reply.example.com");
  vi.stubEnv("INBOUND_REPLY_SECRET", "secret");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Relay alert fallback adapters", () => {
  it("offers email before Discord, and only what is configured", () => {
    expect(createRelayFallback().channels).toEqual(["email", "discord"]);
    vi.stubEnv("RESEND_API_KEY", "");
    expect(createRelayFallback().channels).toEqual(["discord"]);
    vi.stubEnv("DISCORD_WEBHOOK_URL", "");
    expect(createRelayFallback().channels).toEqual([]);
  });

  it("emails only the admin addresses, once per key, with no reply address", async () => {
    fetchMock.mockResolvedValue(json(200, { id: "email-1" }));
    await createRelayFallback().send("email", alert);
    const { body, headers, init } = lastRequest();
    expect(body.to).toEqual(["kyle@example.com", "admin@example.com"]);
    expect(body.reply_to).toBeUndefined();
    expect(body.html).toContain("&lt;b&gt;hi&lt;/b&gt;<br />");
    expect(body.text).toContain(alert.url);
    expect(headers.get("Idempotency-Key")).toBe(alert.key);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("emails the business inbox when no admin address is set", async () => {
    vi.stubEnv("CONTACT_EMAIL", "");
    vi.stubEnv("CRM_ADMIN_EMAILS", "");
    fetchMock.mockResolvedValue(json(200, { id: "email-1" }));
    await createRelayFallback().send("email", alert);
    expect(lastRequest().body.to).toEqual([BUSINESS_EMAIL]);
  });

  it.each([
    [422, "validation_error", false],
    [429, "rate_limit_exceeded", false],
    [500, "application_error", true],
    [409, "invalid_idempotent_request", true],
  ])("reads Resend's %i (%s) as uncertain: %s", async (statusCode, name, uncertain) => {
    fetchMock.mockResolvedValue(json(statusCode, { statusCode, name, message: "nope" }));
    const error = await failure(createRelayFallback().send("email", alert));
    expect(error).toBeInstanceOf(Error);
    expect(providerOutcomeUncertain(error)).toBe(uncertain);
  });

  it("reads a lost connection to either channel as uncertain", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    for (const channel of ["email", "discord"] as const) {
      const error = await failure(createRelayFallback().send(channel, alert));
      expect(error).toBeInstanceOf(Error);
      expect(providerOutcomeUncertain(error)).toBe(true);
    }
  });

  it("posts to Discord without mentions, and reports a refusal", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { id: "1" }));
    await createRelayFallback().send("discord", alert);
    const { url, body } = lastRequest();
    expect(url).toBe("https://discord.test/api/webhooks/1/abc?wait=true");
    expect(body).toMatchObject({ content: `${alert.text}\n${alert.url}`, allowed_mentions: { parse: [] } });

    fetchMock.mockResolvedValueOnce(json(404, { message: "Unknown Webhook", code: 10015 }));
    const error = await failure(createRelayFallback().send("discord", alert));
    expect(providerOutcomeUncertain(error)).toBe(false);
  });
});

describe("Supabase ticket store: Relay alert deliveries", () => {
  type StoreClient = Parameters<typeof createSupabaseTicketStore>[0];
  const at = "2027-01-02T15:00:00+00:00";
  const row = {
    id: "d1",
    ticket_id: null,
    message_id: null,
    conversation_message_id: null,
    unmatched_text_id: null,
    bank_document_id: "doc-1",
    body: "b",
    state: "sending",
    delivered_via: null,
    attempts: 1,
    created_at: at,
    updated_at: at,
  };
  const delivery = {
    id: "d1",
    alert: { ticketId: null, messageId: null, bankDocumentId: "doc-1", body: "b" },
    state: "sending",
    attempts: 1,
    createdAt: at,
  };

  function storeWith(data: unknown, error: unknown = null) {
    const calls: Array<[string, unknown[]]> = [];
    const query: Record<string, unknown> = {};
    for (const method of ["update", "select", "eq", "gte", "order", "limit"]) {
      query[method] = (...args: unknown[]) => {
        calls.push([method, args]);
        return query;
      };
    }
    query.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ data, error }).then(resolve);
    const rpc = vi.fn(async () => ({ data, error }));
    const store = createSupabaseTicketStore({ from: () => query, rpc } as unknown as StoreClient);
    return { store, calls, rpc };
  }

  it("starts and claims through the database functions", async () => {
    const { store, rpc } = storeWith({ ...row, claimed: true });
    expect(await store.startRelayDelivery(delivery.alert, at)).toEqual({ claimed: true, delivery });
    expect(rpc).toHaveBeenCalledWith("desk_start_relay_delivery", {
      p_ticket_id: null,
      p_message_id: null,
      p_conversation_message_id: null,
      p_unmatched_text_id: null,
      p_bank_document_id: "doc-1",
      p_body: "b",
      p_at: at,
    });
    expect(await storeWith(null).store.claimRelayDelivery("d1", at)).toBeNull();
    await expect(storeWith(null, { code: "PGRST202" }).store.startRelayDelivery(delivery.alert, at)).rejects.toThrow();
  });

  it("finishes only the attempt it holds, and lists owed ones", async () => {
    const { store, calls } = storeWith([row]);
    await store.finishRelayDelivery(delivery, { state: "delivered", via: "email" }, at);
    expect(calls).toEqual([
      ["update", [{ state: "delivered", delivered_via: "email", updated_at: at }]],
      ["eq", ["id", "d1"]],
      ["eq", ["attempts", 1]],
      ["eq", ["state", "sending"]],
    ]);
    expect(await store.listOwedRelayDeliveries(at, 50)).toEqual([delivery]);
    expect(calls).toContainEqual(["eq", ["state", "owed"]]);
    expect(calls).toContainEqual(["gte", ["created_at", at]]);
  });
});
