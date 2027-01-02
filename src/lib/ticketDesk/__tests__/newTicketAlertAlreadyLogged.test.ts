import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupabaseTicketStore } from "@/lib/ticketDesk/production";
import { created, createTestDesk } from "@/lib/ticketDesk/testing";

const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };
const jane = { id: "user-1", email: "jane@acme.example" };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...acme, memberEmails: [jane.email] });
  world.relayFallback.channels = ["email"];
  for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  return world;
}
type World = ReturnType<typeof setup>;

/** A Portal Ticket whose follow-up nobody has run: as the code before follow-ups left it. */
async function openPortal(world: World) {
  const opened = created(
    await world.desk.createPortalTicket({ organization: acme, author: jane, title: "Form", description: "It broke." }),
  );
  return opened.ticket;
}

/** The alert the code before follow-ups logged, without marking the follow-up. */
function logEarlierAlert(world: World, ticketId: string, messageId: string | null = null) {
  return world.store.startRelayAlert({
    ticketId,
    messageId,
    body: "[#1 Acme] Form: It broke.",
    sentAt: world.clock.now().toISOString(),
  });
}

async function sweep(world: World) {
  world.clock.set("2026-12-03T14:00:00.000Z");
  world.store.expireFollowUpClaims();
  return world.desk.resumeUnfinishedFollowUps();
}

const done = (world: World, ticketId: string) => world.store.followUps.get(ticketId)?.done;

afterEach(() => vi.restoreAllMocks());

describe("ticket desk: a new Ticket's alert that was logged before its follow-up ran", () => {
  it("is not sent again when it went out", async () => {
    const world = setup();
    const ticket = await openPortal(world);
    await world.store.finishRelayAlert(await logEarlierAlert(world, ticket.id), "SMearlier");

    expect(await sweep(world)).toEqual({ resumed: 1, errors: 0 });

    expect(world.sms.sent).toEqual([]);
    expect(world.relayFallback.sent).toEqual([]);
    expect(world.store.relayAlerts).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(1);
    expect(done(world, ticket.id)).toBe(true);
  });

  it("is sent when the earlier one is still pending, as a failure the log missed would be", async () => {
    const world = setup();
    const ticket = await openPortal(world);
    await logEarlierAlert(world, ticket.id);

    await sweep(world);

    expect(world.sms.sent).toHaveLength(1);
    expect(world.relayFallback.sent).toEqual([]);
    expect(done(world, ticket.id)).toBe(true);
  });

  it("is sent when the earlier one definitely didn't go out", async () => {
    const world = setup();
    const ticket = await openPortal(world);
    await world.store.finishRelayAlert(await logEarlierAlert(world, ticket.id), null);

    await sweep(world);

    expect(world.sms.sent).toHaveLength(1);
    expect(done(world, ticket.id)).toBe(true);
  });

  it("is still sent after an alert about a later reply or another Ticket", async () => {
    const world = setup();
    const other = world.store.seedTicket({ organizationId: "org-1" });
    await world.store.finishRelayAlert(await logEarlierAlert(world, other.id), "SMother");
    const ticket = await openPortal(world);
    await world.desk.recordClientReply({ ticketId: ticket.id, author: jane, body: "Any news?", channel: "portal" });
    expect(world.sms.sent).toHaveLength(1);

    await sweep(world);

    expect(world.sms.sent).toHaveLength(2);
    expect(world.sms.sent[1].body).toContain("Form: It broke.");
  });

  it("waits for the next sweep when the log can't be read", async () => {
    const world = setup();
    const ticket = await openPortal(world);
    vi.spyOn(world.store, "hasNewTicketAlert").mockRejectedValueOnce(new Error("db blip"));

    await sweep(world);
    expect(world.sms.sent).toEqual([]);
    expect(world.notion.tasks.size).toBe(1);
    expect(done(world, ticket.id)).toBe(false);

    await sweep(world);
    expect(world.sms.sent).toHaveLength(1);
    expect(done(world, ticket.id)).toBe(true);
  });
});

describe("Supabase ticket store: a new Ticket's logged alert", () => {
  function storeWith(result: { data: unknown; error: unknown }) {
    const calls: Array<[string, unknown[]]> = [];
    const query: Record<string, unknown> = {};
    for (const method of ["select", "eq", "is", "not", "limit"]) {
      query[method] = (...args: unknown[]) => {
        calls.push([method, args]);
        return query;
      };
    }
    query.then = (resolve: (value: typeof result) => unknown) => Promise.resolve(result).then(resolve);
    const from = (table: string) => {
      calls.push(["from", [table]]);
      return query;
    };
    const client = { from } as unknown as Parameters<typeof createSupabaseTicketStore>[0];
    return { store: createSupabaseTicketStore(client), calls };
  }

  it("looks for a sent alert about the Ticket itself", async () => {
    const { store, calls } = storeWith({ data: [{ id: "a1" }], error: null });
    expect(await store.hasNewTicketAlert("t1")).toBe(true);
    expect(calls).toContainEqual(["from", ["relay_alerts"]]);
    expect(calls).toContainEqual(["eq", ["ticket_id", "t1"]]);
    expect(calls).toContainEqual(["is", ["message_id", null]]);
    expect(calls).toContainEqual(["not", ["provider_message_id", "is", null]]);
    expect(await storeWith({ data: [], error: null }).store.hasNewTicketAlert("t1")).toBe(false);
  });

  it("throws without the database's message", async () => {
    const { store } = storeWith({ data: null, error: { message: "secret detail", code: "XX000" } });
    const error = await store.hasNewTicketAlert("t1").catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain("secret");
  });
});
