import { afterEach, describe, expect, it, vi } from "vitest";
import { WELCOME_TEXT } from "@/lib/ticketDesk/desk";
import { createTestDesk, testKylePhone } from "@/lib/ticketDesk/testing";

const janePhone = "+14785550101";
const strangerPhone = "+14785550999";
const acme = { id: "org-1", name: "Acme", billingType: "monthly_plan" as const };

function setup() {
  const world = createTestDesk();
  world.store.addOrganization({ ...acme, memberEmails: ["jane@acme.example"] });
  world.store.addContactPhone({ organizationId: "org-1", contactName: "Jane", phoneE164: janePhone });
  return world;
}

type World = ReturnType<typeof setup>;

async function clientText(world: World, body: string, sid: string, from = janePhone) {
  const result = await world.desk.receiveClientText({ from, body, providerMessageId: sid, mediaCount: 0 });
  if (result.status === "opened") await result.followUp();
  return result;
}

/** A Text Ticket, then a second text that joins it (the one `#new` splits off). */
async function ticketWithJoinedText(world: World) {
  await clientText(world, "can you swap the hero image?", "SMin1");
  world.clock.set("2026-12-02T16:00:00.000Z");
  await clientText(world, "Separate thing: our domain renews next week", "SMin2");
}

const splitReply = { body: "#new I'll handle the renewal", providerMessageId: "SMkyle-split" };

function textsTo(world: World, to: string, body?: string) {
  return world.sms.sent.filter((m) => m.to === to && (body === undefined || m.body === body));
}

function splitAlerts(world: World) {
  return textsTo(world, testKylePhone).filter((m) => m.body.includes("Split from #"));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ticket desk: a `#new` whose request fails after the commit", () => {
  it("is finished by Twilio's retry: reply, triage, Kyle's alert and the Notion task, each once", async () => {
    const world = setup();
    await ticketWithJoinedText(world);
    vi.spyOn(console, "error").mockImplementation(() => {});

    // The split commits, but its response is lost: the webhook answers 500.
    world.store.loseNextCommitResponse = true;
    await expect(world.desk.receiveRelayReply(splitReply)).rejects.toThrow();
    const newTicket = [...world.store.tickets.values()].at(-1)!;
    expect(newTicket.title).toBe("Separate thing: our domain renews next week");
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(0);
    expect(world.notion.taskFor(newTicket.id)).toBeNull();

    // Twilio retries the same MessageSid: the reply goes out now, and the
    // rest runs after the response.
    const retry = await world.desk.receiveRelayReply(splitReply);
    expect(retry.status).toBe("duplicate");
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
    if (retry.status !== "duplicate" || !retry.followUp) throw new Error("expected a resumed follow-up");
    await retry.followUp();

    expect(world.store.tickets.get(newTicket.id)?.aiTriagedAt).not.toBeNull();
    expect(splitAlerts(world)).toHaveLength(1);
    expect(world.notion.taskFor(newTicket.id)).not.toBeNull();

    // A further retry has nothing left to do.
    world.store.expireFollowUpClaims();
    const again = await world.desk.receiveRelayReply(splitReply);
    expect(again).toEqual({ status: "duplicate" });
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
    expect(splitAlerts(world)).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(2);
    expect(world.triage.requests).toHaveLength(2);
  });

  it("resumes only what is left after the request died mid-follow-up, once its claim expires", async () => {
    const world = setup();
    await ticketWithJoinedText(world);

    // The split and the reply go out, but the after-response follow-up never runs.
    const first = await world.desk.receiveRelayReply(splitReply);
    if (first.status !== "split") throw new Error(first.status);
    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);

    // A retry while the first request's claim is live does nothing.
    expect(await world.desk.receiveRelayReply(splitReply)).toEqual({ status: "duplicate" });

    // Once the lease runs out, a retry resumes the rest without resending the reply.
    world.store.expireFollowUpClaims();
    const retry = await world.desk.receiveRelayReply(splitReply);
    if (retry.status !== "duplicate" || !retry.followUp) throw new Error("expected a resumed follow-up");
    await retry.followUp();

    expect(textsTo(world, janePhone, "I'll handle the renewal")).toHaveLength(1);
    expect(splitAlerts(world)).toHaveLength(1);
    expect(world.notion.taskFor(first.ticket.id)).not.toBeNull();

    // The dead request's follow-up, if it ever ran, sends nothing again.
    await first.followUp();
    expect(splitAlerts(world)).toHaveLength(1);
  });
});

describe("ticket desk: an Unmatched assignment whose request fails after the commit", () => {
  it("is finished by assigning again: triage, the Notion task and the welcome text, each once", async () => {
    const world = setup();
    const recorded = await clientText(world, "hi, this is Bob, the site is down", "SMbob", strangerPhone);
    if (recorded.status !== "unmatched") throw new Error(recorded.status);
    vi.spyOn(console, "error").mockImplementation(() => {});

    world.store.loseNextCommitResponse = true;
    await expect(
      world.desk.assignUnmatchedText({ unmatchedTextId: recorded.unmatchedText.id, organization: acme, contactName: "Bob" }),
    ).rejects.toThrow();
    const ticket = [...world.store.tickets.values()].at(-1)!;
    expect(world.notion.taskFor(ticket.id)).toBeNull();
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(0);

    // Kyle clicks Assign again: it was assigned, and the follow-up resumes.
    const again = await world.desk.assignUnmatchedText({
      unmatchedTextId: recorded.unmatchedText.id,
      organization: acme,
      contactName: "Bob",
    });
    expect(again).toMatchObject({ status: "already_resolved", outcome: "assigned" });
    if (again.status !== "already_resolved" || !again.followUp) throw new Error("expected a resumed follow-up");
    await again.followUp();

    expect(world.store.tickets.get(ticket.id)?.aiTriagedAt).not.toBeNull();
    expect(world.notion.taskFor(ticket.id)).not.toBeNull();
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(1);

    // Nothing is sent or created twice on a further retry.
    world.store.expireFollowUpClaims();
    const third = await world.desk.assignUnmatchedText({
      unmatchedTextId: recorded.unmatchedText.id,
      organization: acme,
      contactName: "Bob",
    });
    expect(third).toEqual({ status: "already_resolved", outcome: "assigned" });
    expect(textsTo(world, strangerPhone, WELCOME_TEXT)).toHaveLength(1);
    expect(world.notion.tasks.size).toBe(1);
    expect(world.triage.requests).toHaveLength(1);
  });
});
