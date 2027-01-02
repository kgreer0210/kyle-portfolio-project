import { afterEach, describe, expect, it, vi } from "vitest";

const generateText = vi.hoisted(() => vi.fn());

vi.mock("ai", () => ({
  generateText,
  Output: { object: (options: unknown) => options },
}));
vi.mock("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: () => ({ chat: () => "model" }),
}));

import { createOpenRouterTriage, createSupabaseTicketStore } from "@/lib/ticketDesk/production";
import { createInMemoryTicketStore } from "@/lib/ticketDesk/testing";

type StoreClient = Parameters<typeof createSupabaseTicketStore>[0];
type Result = { data: unknown; error: unknown };

/** A minimal PostgREST client: every filter returns the chain; awaiting gives the table's result. */
function storeWith(results: Record<string, Result>, rpcResult: Result = { data: null, error: null }) {
  const calls: Array<[string, string, unknown[]]> = [];
  const from = (table: string) => {
    const result = results[table];
    const query: Record<string, unknown> = {};
    for (const method of ["update", "select", "eq", "is", "order"]) {
      query[method] = (...args: unknown[]) => {
        calls.push([table, method, args]);
        return query;
      };
    }
    query.maybeSingle = async () => result;
    query.then = (resolve: (value: Result) => unknown) => Promise.resolve(result).then(resolve);
    return query;
  };
  const store = createSupabaseTicketStore({ from, rpc: async () => rpcResult } as unknown as StoreClient);
  return { store, calls };
}

const ticket = createInMemoryTicketStore().seedTicket({ organizationId: "org-1" });
const at = "2027-01-02T15:00:00+00:00";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Supabase ticket store: a new Ticket's follow-up", () => {
  it.each([
    [null, null, "owed"],
    [at, null, "attempted"],
    [at, at, "settled"],
  ])("reads the alert marks (attempted %s, alerted %s) as %s", async (attempted, alerted, kyleAlert) => {
    const { store } = storeWith(
      {},
      {
        data: {
          ticket_id: "t1",
          kind: "new_ticket",
          welcome_phone: null,
          triage: null,
          kyle_alert_attempted_at: attempted,
          kyle_alerted_at: alerted,
        },
        error: null,
      },
    );
    expect(await store.claimTicketFollowUp("t1")).toEqual({
      ticketId: "t1",
      kind: "new_ticket",
      welcomePhone: null,
      triage: null,
      kyleAlert,
    });
  });

  it("starts an alert only when none was attempted or settled", async () => {
    const { store, calls } = storeWith({ ticket_follow_ups: { data: { ticket_id: "t1" }, error: null } });
    expect(await store.startTicketFollowUpAlert("t1")).toBe(true);
    expect(calls).toContainEqual(["ticket_follow_ups", "update", [{ kyle_alert_attempted_at: expect.any(String) }]]);
    expect(calls).toContainEqual(["ticket_follow_ups", "is", ["kyle_alert_attempted_at", null]]);
    expect(calls).toContainEqual(["ticket_follow_ups", "is", ["kyle_alerted_at", null]]);

    const taken = storeWith({ ticket_follow_ups: { data: null, error: null } });
    expect(await taken.store.startTicketFollowUpAlert("t1")).toBe(false);
  });

  it("marks a settled alert and clears a failed attempt", async () => {
    const { store, calls } = storeWith({ ticket_follow_ups: { data: null, error: null } });
    await store.settleTicketFollowUpAlert("t1", "settled");
    await store.settleTicketFollowUpAlert("t1", "failed");
    expect(calls.filter(([, method]) => method === "update").map(([, , args]) => args[0])).toEqual([
      { kyle_alerted_at: expect.any(String) },
      { kyle_alert_attempted_at: null },
    ]);
    expect(calls).toContainEqual(["ticket_follow_ups", "is", ["kyle_alerted_at", null]]);
  });

  it("reads the client's billing type and the files the Ticket opened with", async () => {
    const { store, calls } = storeWith({
      organizations: { data: { billing_type: "monthly_plan" }, error: null },
      ticket_attachments: { data: [{ file_name: "shot.png" }], error: null },
    });
    expect(await store.getNewTicketTriageContext(ticket)).toEqual({
      billingType: "monthly_plan",
      attachmentNames: ["shot.png"],
    });
    expect(calls).toContainEqual(["organizations", "eq", ["id", "org-1"]]);
    expect(calls).toContainEqual(["ticket_attachments", "eq", ["ticket_id", ticket.id]]);
    expect(calls).toContainEqual(["ticket_attachments", "is", ["message_id", null]]);
  });

  it("throws on a database error, carrying no database message", async () => {
    const failed = { data: null, error: { message: "secret detail", code: "XX000" } };
    const { store } = storeWith({
      ticket_follow_ups: failed,
      organizations: { data: null, error: null },
      ticket_attachments: failed,
    });
    for (const call of [
      store.startTicketFollowUpAlert("t1"),
      store.settleTicketFollowUpAlert("t1", "settled"),
      store.getNewTicketTriageContext(ticket),
    ]) {
      const error = await call.then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain("secret");
    }
  });
});

describe("OpenRouter triage: the desk's timeout", () => {
  it("aborts the model call and reports failed triage", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.spyOn(console, "error").mockImplementation(() => {});
    generateText.mockImplementation(
      ({ abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise((_, reject) => abortSignal.addEventListener("abort", () => reject(abortSignal.reason))),
    );
    const controller = new AbortController();
    const outcome = createOpenRouterTriage().analyze(
      { ticket, billingType: null, attachmentNames: [] },
      controller.signal,
    );
    controller.abort();
    await expect(outcome).resolves.toBe("failed");
  });
});
