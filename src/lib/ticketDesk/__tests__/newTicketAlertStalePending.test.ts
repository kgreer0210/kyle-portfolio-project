import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupabaseTicketStore } from "@/lib/ticketDesk/production";
import { created, createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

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

async function openPortal(world: World) {
  return created(
    await world.desk.createPortalTicket({ organization: acme, author: jane, title: "Form", description: "It broke." }),
  );
}

async function sweep(world: World) {
  world.clock.set("2026-12-03T14:00:00.000Z");
  world.store.expireFollowUpClaims();
  return world.desk.resumeUnfinishedFollowUps();
}

const done = (world: World, ticketId: string) => world.store.followUps.get(ticketId)?.done;
const reached = (world: World) => world.sms.sent.length + world.relayFallback.sent.length;

/** The Relay alert log can't record how a text ended, so its row stays pending. */
function breakLogOutcome(world: World) {
  vi.spyOn(world.store, "finishRelayAlert").mockRejectedValue(new Error("db blip"));
  vi.spyOn(world.store, "discardRelayAlert").mockRejectedValue(new Error("db blip"));
}

/** Every reason nothing is texted, each with the way to make it work again. */
const notTexted: Array<[string, (world: World) => unknown, (world: World) => void]> = [
  ["Twilio refused it", (world) => (world.sms.failing = true), (world) => (world.sms.failing = false)],
  ["the gateway was disabled", (world) => (world.sms.disabled = true), (world) => (world.sms.disabled = false)],
  [
    "the opt-out check failed",
    (world) => (world.store.failOptOutLookup = true),
    (world) => (world.store.failOptOutLookup = false),
  ],
  [
    "Kyle's phone had opted out",
    (world) =>
      world.store.recordTextKeywordConsent({
        phoneE164: testKylePhone,
        consent: false,
        keyword: "STOP",
        occurredAt: world.clock.now().toISOString(),
      }),
    () => {},
  ],
];

afterEach(() => vi.restoreAllMocks());

describe("ticket desk: a new Ticket's alert whose log row stayed pending", () => {
  it.each(notTexted)("is sent once on a later sweep after %s and the fallback failed", async (_name, fail, mend) => {
    const world = setup();
    await fail(world);
    world.relayFallback.failing = ["email"];
    breakLogOutcome(world);
    const { ticket, followUp } = await openPortal(world);

    await followUp();
    expect(reached(world)).toBe(0);
    expect(world.store.relayAlerts).toHaveLength(1);
    expect(done(world, ticket.id)).toBe(false);

    // A second failure leaves it owed again.
    await sweep(world);
    expect(reached(world)).toBe(0);
    expect(done(world, ticket.id)).toBe(false);

    mend(world);
    world.relayFallback.failing = [];
    await sweep(world);
    await sweep(world);

    expect(reached(world)).toBe(1);
    expect(done(world, ticket.id)).toBe(true);
  });

  it.each<[string, (world: World) => void]>([
    ["the text timed out", (world) => (world.sms.timingOut = true)],
    [
      "the fallback timed out",
      (world) => {
        world.sms.failing = true;
        world.relayFallback.timingOut = ["email"];
      },
    ],
  ])("is never sent again when %s on a retry", async (_name, timeOut) => {
    const world = setup();
    world.sms.failing = true;
    world.relayFallback.failing = ["email"];
    world.notion.failing = true;
    breakLogOutcome(world);
    const { ticket, followUp } = await openPortal(world);
    await followUp();

    world.sms.failing = false;
    world.relayFallback.failing = [];
    timeOut(world);
    await sweep(world);
    expect(reached(world)).toBe(1);
    expect(done(world, ticket.id)).toBe(false);

    world.sms.failing = false;
    world.sms.timingOut = false;
    world.relayFallback.timingOut = [];
    world.notion.failing = false;
    await sweep(world);

    expect(reached(world)).toBe(1);
    expect(done(world, ticket.id)).toBe(true);
  });

  it("is never sent again when a retry timed out and settling it failed", async () => {
    const world = setup();
    world.sms.failing = true;
    world.relayFallback.failing = ["email"];
    breakLogOutcome(world);
    const { ticket, followUp } = await openPortal(world);
    await followUp();

    world.sms.failing = false;
    world.sms.timingOut = true;
    vi.spyOn(world.store, "settleTicketFollowUpAlert").mockRejectedValueOnce(new Error("db blip"));
    await sweep(world);
    expect(reached(world)).toBe(1);
    expect(done(world, ticket.id)).toBe(false);

    world.sms.timingOut = false;
    await sweep(world);

    expect(reached(world)).toBe(1);
    expect(done(world, ticket.id)).toBe(true);
  });

  it("is never sent again when the retry's request died while sending it", async () => {
    const world = setup();
    world.sms.failing = true;
    world.relayFallback.failing = ["email"];
    breakLogOutcome(world);
    const { ticket, followUp } = await openPortal(world);
    await followUp();

    world.sms.failing = false;
    world.sms.onSend = () => new Promise<void>(() => {});
    void sweep(world);
    await vi.waitFor(() => expect(world.store.relayAlerts).toHaveLength(2));

    world.sms.onSend = null;
    world.relayFallback.failing = [];
    expect(await sweep(world)).toEqual({ resumed: 1, errors: 0 });

    expect(reached(world)).toBe(0);
    expect(world.store.relayAlerts).toHaveLength(2);
    expect(done(world, ticket.id)).toBe(true);
  });
});

describe("Supabase ticket store: a new Ticket's pending log row", () => {
  type Row = Record<string, string | boolean | null>;

  /** A PostgREST client that applies the query's filters to `relay_alerts` rows. */
  function storeWith(rows: Row[]) {
    const from = (table: string) => {
      expect(table).toBe("relay_alerts");
      let found = rows;
      const where = (keep: (row: Row) => boolean) => {
        found = found.filter(keep);
        return query;
      };
      const is = (value: Row[string], literal: string) =>
        literal === "null" ? value === null : String(value) === literal;
      const query = {
        select: () => query,
        limit: () => query,
        eq: (column: string, value: Row[string]) => where((row) => row[column] === value),
        is: (column: string, value: Row[string]) => where((row) => row[column] === value),
        not: (column: string, operator: string, value: Row[string]) => {
          expect(operator).toBe("is");
          return where((row) => row[column] !== value);
        },
        or: (filters: string) =>
          where((row) =>
            filters.split(",").some((filter) => {
              const [column, ...rest] = filter.split(".");
              return rest[0] === "not" ? !is(row[column], rest[2]) : is(row[column], rest[1]);
            }),
          ),
        then: (resolve: (value: { data: Row[]; error: null }) => unknown) =>
          Promise.resolve({ data: found, error: null }).then(resolve),
      };
      return query;
    };
    return createSupabaseTicketStore({ from } as unknown as Parameters<typeof createSupabaseTicketStore>[0]);
  }

  const row = (overrides: Row): Row => ({
    id: "a1",
    ticket_id: "t1",
    message_id: null,
    provider_message_id: null,
    pending: false,
    ...overrides,
  });

  it("doesn't count as an alert that went out", async () => {
    expect(await storeWith([row({ pending: true })]).hasNewTicketAlert("t1")).toBe(false);
    expect(await storeWith([row({})]).hasNewTicketAlert("t1")).toBe(false);
  });

  it("doesn't hide one Twilio took", async () => {
    const rows = [row({ pending: true }), row({ id: "a2", provider_message_id: "SM1" })];
    expect(await storeWith(rows).hasNewTicketAlert("t1")).toBe(true);
  });
});
