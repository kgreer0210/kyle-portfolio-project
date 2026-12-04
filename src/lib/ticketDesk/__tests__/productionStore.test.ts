import { describe, expect, it, vi } from "vitest";
import { createSupabaseTicketStore, welcomeContactNumbers } from "@/lib/ticketDesk/production";

type StoreClient = Parameters<typeof createSupabaseTicketStore>[0];

const ticketRow = {
  id: "11111111-1111-4111-8111-111111111111",
  number: 42,
  organization_id: "22222222-2222-4222-8222-222222222222",
  created_by: null,
  type: "request",
  channel: "text",
  status: "open",
  priority: "normal",
  category: null,
  title: "Synthetic title",
  description: "Synthetic description",
  done_at: null,
  last_activity_at: "2026-12-02T15:00:00+00:00",
  ai_triaged_at: null,
  created_at: "2026-12-02T15:00:00+00:00",
  updated_at: "2026-12-02T15:00:00.123456+00:00",
  organizations: { name: "Acme" },
};

function storeWith(rpcResult: { data: unknown; error: unknown }) {
  const rpc = vi.fn(async () => rpcResult);
  // Any table read would be a second round trip that can fail after the commit.
  const from = vi.fn(() => {
    throw new Error("unexpected table read");
  });
  const store = createSupabaseTicketStore({ rpc, from } as unknown as StoreClient);
  return { store, rpc, from };
}

const claim = {
  providerMessageId: "SMsynthetic1",
  fromNumber: "+14785550188",
  receivedAt: "2026-12-02T15:00:00.000Z",
};

const heldConversationRow = {
  id: "33333333-3333-4333-8333-333333333333",
  number: 7,
  organization_id: ticketRow.organization_id,
  state: "held",
  ticket_id: null,
  held_at: "2026-12-02T15:00:00+00:00",
  organizations: { name: "Acme" },
};

const heldTextRow = {
  id: "44444444-4444-4444-8444-444444444444",
  held_conversation_id: heldConversationRow.id,
  from_number: claim.fromNumber,
  body: "Synthetic thanks",
  received_at: "2026-12-02T15:00:00+00:00",
};

describe("Supabase ticket store: holdClientText", () => {
  const input = {
    claim,
    organizationId: ticketRow.organization_id,
    body: "Synthetic thanks",
    joinSince: "2026-11-29T15:00:00.000Z",
  };

  it("returns the held conversation and text the RPC wrote, with no separate read", async () => {
    const { store, rpc, from } = storeWith({
      data: [
        {
          out_status: "held",
          out_ticket: null,
          out_conversation: heldConversationRow,
          out_is_new: true,
          out_held_text: heldTextRow,
        },
      ],
      error: null,
    });

    const result = await store.holdClientText(input);

    expect(result).toEqual({
      status: "held",
      isNew: true,
      conversation: {
        id: heldConversationRow.id,
        number: 7,
        organizationId: ticketRow.organization_id,
        organizationName: "Acme",
        state: "held",
        ticketId: null,
        heldAt: heldConversationRow.held_at,
      },
      heldText: {
        id: heldTextRow.id,
        heldConversationId: heldConversationRow.id,
        fromNumber: claim.fromNumber,
        body: "Synthetic thanks",
        receivedAt: heldTextRow.received_at,
      },
    });
    expect(rpc).toHaveBeenCalledWith("desk_hold_client_text", {
      p_provider_message_id: claim.providerMessageId,
      p_from_number: claim.fromNumber,
      p_received_at: claim.receivedAt,
      p_organization_id: ticketRow.organization_id,
      p_body: "Synthetic thanks",
      p_join_since: "2026-11-29T15:00:00.000Z",
    });
    expect(from).not.toHaveBeenCalled();
  });

  it.each(["duplicate", "rerouted"] as const)("maps %s", async (status) => {
    const { store } = storeWith({ data: [{ out_status: status }], error: null });
    expect(await store.holdClientText(input)).toEqual({ status });
  });

  it("maps join to the Ticket the re-check found, with no separate read", async () => {
    const { store, from } = storeWith({ data: [{ out_status: "join", out_ticket: ticketRow }], error: null });
    expect(await store.holdClientText(input)).toEqual({
      status: "join",
      ticket: expect.objectContaining({ id: ticketRow.id, number: 42 }),
    });
    expect(from).not.toHaveBeenCalled();
  });

  it("throws on an unexpected answer, without its content", async () => {
    const { store } = storeWith({ data: [{ out_status: "held", out_conversation: null }], error: null });
    await expect(store.holdClientText(input)).rejects.toThrow();
  });
});

describe("Supabase ticket store: appendClientText", () => {
  it("passes the expected client and maps each outcome", async () => {
    const { store, rpc } = storeWith({
      data: [{ out_status: "appended", out_message_id: "m-1", out_previous_status: "done" }],
      error: null,
    });
    const result = await store.appendClientText({
      claim,
      organizationId: ticketRow.organization_id,
      ticketId: ticketRow.id,
      body: "Synthetic body",
    });
    expect(result).toEqual({ status: "appended", messageId: "m-1", previousStatus: "done" });
    expect(rpc).toHaveBeenCalledWith(
      "desk_append_client_text",
      expect.objectContaining({ p_organization_id: ticketRow.organization_id, p_ticket_id: ticketRow.id }),
    );

    for (const status of ["duplicate", "rerouted"] as const) {
      const { store: other } = storeWith({
        data: [{ out_status: status, out_message_id: null, out_previous_status: null }],
        error: null,
      });
      expect(
        await other.appendClientText({ claim, organizationId: "o", ticketId: "t", body: "b" }),
      ).toEqual({ status });
    }
  });
});

describe("Supabase ticket store: splitText and assignUnmatchedTexts", () => {
  it("splitText returns the new Ticket the RPC created, with no separate read", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ ticket_id: ticketRow.id, ticket_number: 42, reply_message_id: "m-1", out_ticket: ticketRow }],
      error: null,
    });

    const result = await store.splitText({
      claim: { providerMessageId: "SMkyle", body: "#new", receivedAt: claim.receivedAt },
      messageId: "m-0",
      fromTicketId: "33333333-3333-4333-8333-333333333333",
      title: "Synthetic title",
      reply: null,
      at: claim.receivedAt,
    });

    expect(result).toEqual({
      ticket: expect.objectContaining({ id: ticketRow.id, number: 42, organizationName: "Acme" }),
      replyMessageId: "m-1",
    });
    expect(rpc).toHaveBeenCalledWith("desk_split_text", expect.any(Object));
    expect(from).not.toHaveBeenCalled();
  });

  it("splitText maps no row to null", async () => {
    const { store } = storeWith({ data: [], error: null });
    const result = await store.splitText({
      claim: { providerMessageId: "SMkyle", body: "#new", receivedAt: claim.receivedAt },
      messageId: "m-0",
      fromTicketId: "t",
      title: "t",
      reply: null,
      at: claim.receivedAt,
    });
    expect(result).toBeNull();
  });

  it("assignUnmatchedTexts returns the assigned Ticket the RPC created, with no separate read", async () => {
    const { store, from } = storeWith({
      data: [{ out_status: "assigned", out_ticket_id: ticketRow.id, out_saved_contact: true, out_ticket: ticketRow }],
      error: null,
    });

    const result = await store.assignUnmatchedTexts({
      unmatchedTextId: "u-1",
      organizationId: ticketRow.organization_id,
      contactName: "Jane",
      titles: {},
      at: claim.receivedAt,
    });

    expect(result).toEqual({
      status: "assigned",
      ticket: expect.objectContaining({ id: ticketRow.id, organizationName: "Acme" }),
      savedContact: true,
    });
    expect(from).not.toHaveBeenCalled();
  });
});

describe("Supabase ticket store: approveHeldConversation", () => {
  const input = {
    heldConversationId: heldConversationRow.id,
    claim: { providerMessageId: "SMkyleok", body: "#ok on it", receivedAt: claim.receivedAt },
    settledBy: null,
    titles: { [heldTextRow.id]: "Synthetic title" },
    reply: { authorId: "55555555-5555-4555-8555-555555555555", body: "on it" },
    at: claim.receivedAt,
  };

  it("returns the Ticket the RPC opened, with no separate read", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ out_status: "approved", out_ticket: ticketRow, out_reply_message_id: "m-1" }],
      error: null,
    });

    const result = await store.approveHeldConversation(input);

    expect(result).toEqual({
      status: "approved",
      ticket: expect.objectContaining({ id: ticketRow.id, number: 42, organizationName: "Acme" }),
      replyMessageId: "m-1",
    });
    expect(rpc).toHaveBeenCalledWith("desk_approve_held_conversation", {
      p_held_conversation_id: heldConversationRow.id,
      p_relay_provider_message_id: "SMkyleok",
      p_reply_text: "#ok on it",
      p_received_at: claim.receivedAt,
      p_settled_by: null,
      p_titles: input.titles,
      p_author_id: input.reply.authorId,
      p_reply_body: "on it",
      p_at: claim.receivedAt,
    });
    expect(from).not.toHaveBeenCalled();
  });

  it("passes no Relay reply for an admin approval", async () => {
    const { store, rpc } = storeWith({
      data: [{ out_status: "approved", out_ticket: ticketRow, out_reply_message_id: null }],
      error: null,
    });

    await store.approveHeldConversation({ ...input, claim: null, settledBy: "admin-1", reply: null });

    expect(rpc).toHaveBeenCalledWith(
      "desk_approve_held_conversation",
      expect.objectContaining({
        p_relay_provider_message_id: null,
        p_reply_text: null,
        p_received_at: null,
        p_settled_by: "admin-1",
        p_author_id: null,
        p_reply_body: null,
      }),
    );
  });

  it("maps an already approved conversation to its Ticket", async () => {
    const { store } = storeWith({
      data: [{ out_status: "already_approved", out_ticket: ticketRow, out_reply_message_id: null }],
      error: null,
    });
    expect(await store.approveHeldConversation(input)).toEqual({
      status: "already_approved",
      ticket: expect.objectContaining({ id: ticketRow.id }),
    });
  });

  it.each(["duplicate", "not_found", "answered", "ignored"] as const)("maps %s", async (status) => {
    const { store } = storeWith({ data: [{ out_status: status }], error: null });
    expect(await store.approveHeldConversation(input)).toEqual({ status });
  });

  it("throws on an unexpected answer, without its content", async () => {
    const { store } = storeWith({ data: [{ out_status: "approved", out_ticket: null }], error: null });
    await expect(store.approveHeldConversation(input)).rejects.toThrow();
  });
});

describe("Supabase ticket store: ignoreHeldConversation", () => {
  const input = {
    heldConversationId: heldConversationRow.id,
    claim: { providerMessageId: "SMkyleignore", body: "IGNORE", receivedAt: claim.receivedAt },
    settledBy: null,
    at: claim.receivedAt,
  };

  it("ignores in one RPC keyed by the reply's MessageSid, with no table read", async () => {
    const { store, rpc, from } = storeWith({ data: "ignored", error: null });

    expect(await store.ignoreHeldConversation(input)).toBe("ignored");
    expect(rpc).toHaveBeenCalledWith("desk_ignore_held_conversation", {
      p_held_conversation_id: heldConversationRow.id,
      p_relay_provider_message_id: "SMkyleignore",
      p_reply_text: "IGNORE",
      p_received_at: claim.receivedAt,
      p_settled_by: null,
      p_at: claim.receivedAt,
    });
    expect(from).not.toHaveBeenCalled();
  });

  it("passes no Relay reply for an admin ignore", async () => {
    const { store, rpc } = storeWith({ data: "ignored", error: null });

    await store.ignoreHeldConversation({ ...input, claim: null, settledBy: "admin-1" });

    expect(rpc).toHaveBeenCalledWith(
      "desk_ignore_held_conversation",
      expect.objectContaining({
        p_relay_provider_message_id: null,
        p_reply_text: null,
        p_received_at: null,
        p_settled_by: "admin-1",
      }),
    );
  });

  it.each(["approved", "answered", "not_found", "duplicate"] as const)("maps %s", async (status) => {
    const { store } = storeWith({ data: status, error: null });
    expect(await store.ignoreHeldConversation(input)).toBe(status);
  });

  it("throws on an unexpected answer, without its content", async () => {
    const { store } = storeWith({ data: "held", error: null });
    await expect(store.ignoreHeldConversation(input)).rejects.toThrow("ignore held conversation");
  });
});

describe("Supabase ticket store: authorizeClientText", () => {
  it("authorizes in one RPC with the expected client, and no table read", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ out_status: "authorized", out_to_number: "+14785550188", out_outbound_id: "o-1" }],
      error: null,
    });

    const result = await store.authorizeClientText({
      ticketId: ticketRow.id,
      organizationId: ticketRow.organization_id,
      kind: "done",
      at: claim.receivedAt,
    });

    expect(result).toEqual({ status: "authorized", to: "+14785550188", outboundId: "o-1" });
    expect(rpc).toHaveBeenCalledWith("desk_authorize_client_text", {
      p_ticket_id: ticketRow.id,
      p_organization_id: ticketRow.organization_id,
      p_kind: "done",
      p_at: claim.receivedAt,
    });
    expect(from).not.toHaveBeenCalled();
  });

  it.each(["wrong_client", "no_number", "not_client_number", "texting_off", "opted_out"] as const)(
    "maps %s",
    async (status) => {
      const { store } = storeWith({
        data: [{ out_status: status, out_to_number: null, out_outbound_id: null }],
        error: null,
      });
      const result = await store.authorizeClientText({
        ticketId: "t",
        organizationId: "o",
        kind: "reply",
        at: claim.receivedAt,
      });
      expect(result).toEqual({ status });
    },
  );
});

describe("welcomeContactNumbers", () => {
  it("keeps welcoming the other numbers when one throws, logging no number", async () => {
    const phones = ["+14785550101", "+14785550102", "+14785550103"];
    const tried: string[] = [];
    const logged: unknown[][] = [];
    const error = vi.spyOn(console, "error").mockImplementation((...args) => {
      logged.push(args);
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    const desk = {
      async welcomeContactNumber(phone: string) {
        tried.push(phone);
        if (phone === phones[0]) throw new Error(`Twilio rejected ${phone}`);
        return { status: "sent" as const };
      },
    };

    await welcomeContactNumbers(phones, () => desk);

    expect(tried).toEqual(phones);
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain("4785550101");
    error.mockRestore();
  });
});

/** A minimal PostgREST query chain: every filter returns itself; awaiting gives `result`. */
function chain(result: { data: unknown; error: unknown }, record: Array<[string, unknown[]]> = []) {
  const query: Record<string, unknown> = {};
  for (const method of ["insert", "update", "delete", "select", "eq", "is", "or", "gte", "order", "limit"]) {
    query[method] = (...args: unknown[]) => {
      record.push([method, args]);
      return query;
    };
  }
  query.single = async () => result;
  query.maybeSingle = async () => result;
  query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return query;
}

describe("Supabase ticket store: Notion task create claim", () => {
  it("starts a claim, and reads back an earlier one on a unique violation", async () => {
    const results = [
      { data: null, error: { code: "23505" } },
      {
        data: { attempted_at: "2026-12-02T15:00:00+00:00", notion_task_id: "task-1", uncertain_at: null },
        error: null,
      },
    ];
    const from = vi.fn(() => chain(results.shift()!));
    const store = createSupabaseTicketStore({ from } as unknown as StoreClient);

    expect(await store.startNotionTaskCreate("t1", "2026-12-02T15:00:00.000Z")).toEqual({
      status: "attempted",
      attemptedAt: "2026-12-02T15:00:00+00:00",
      taskId: "task-1",
      uncertainNoticed: false,
    });
    const fresh = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: null, error: null })),
    } as unknown as StoreClient);
    expect(await fresh.startNotionTaskCreate("t1", "2026-12-02T15:00:00.000Z")).toEqual({ status: "started" });
  });

  it("throws on any other error, carrying no database message", async () => {
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: null, error: { code: "42501", message: "+14785550188" } })),
    } as unknown as StoreClient);
    await expect(store.startNotionTaskCreate("t1", "2026-12-02T15:00:00.000Z")).rejects.toThrow(
      /^startNotionTaskCreate failed$/,
    );
  });
});

describe("Supabase ticket store: Relay alerts", () => {
  it("counts a pending alert as routable and marks it pending", async () => {
    const record: Array<[string, unknown[]]> = [];
    const store = createSupabaseTicketStore({
      from: vi.fn(() =>
        chain(
          {
            data: {
              ticket_id: "t1",
              unmatched_text_id: null,
              message_id: null,
              body: "[#1 Acme] hi",
              sent_at: "2026-12-02T15:00:00+00:00",
              provider_message_id: null,
              pending: true,
            },
            error: null,
          },
          record,
        ),
      ),
    } as unknown as StoreClient);

    const alert = await store.findLatestRelayAlert({ since: "2026-11-25T15:00:00.000Z" });

    expect(alert).toMatchObject({ ticketId: "t1", providerMessageId: null, pending: true });
    expect(record).toContainEqual(["or", ["provider_message_id.not.is.null,pending.is.true"]]);
  });

  it("finds any pending alert in the window, not only the latest", async () => {
    const record: Array<[string, unknown[]]> = [];
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: null, count: 1, error: null } as never, record)),
    } as unknown as StoreClient);

    expect(await store.hasPendingRelayAlert({ since: "2026-11-25T15:00:00.000Z" })).toBe(true);
    expect(record).toContainEqual(["eq", ["pending", true]]);
    expect(record).toContainEqual(["gte", ["sent_at", "2026-11-25T15:00:00.000Z"]]);
    expect(record.some(([method]) => method === "limit" || method === "order")).toBe(false);

    const none = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: null, count: 0, error: null } as never)),
    } as unknown as StoreClient);
    expect(await none.hasPendingRelayAlert({ since: "2026-11-25T15:00:00.000Z" })).toBe(false);
  });

  it("logs an alert as pending before the send, and finishes only a pending one", async () => {
    const record: Array<[string, unknown[]]> = [];
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: { id: "alert-1" }, error: null }, record)),
    } as unknown as StoreClient);

    expect(
      await store.startRelayAlert({ ticketId: "t1", messageId: null, body: "b", sentAt: "2026-12-02T15:00:00.000Z" }),
    ).toBe("alert-1");
    expect(record[0]).toEqual(["insert", [expect.objectContaining({ pending: true, provider_message_id: null })]]);
    await store.finishRelayAlert("alert-1", "SM1");
    expect(record).toContainEqual(["update", [{ provider_message_id: "SM1", pending: false }]]);
    expect(record).toContainEqual(["eq", ["pending", true]]);
  });
});

describe("Supabase ticket store: held-text answers", () => {
  const input = {
    heldConversationId: heldConversationRow.id,
    organizationId: ticketRow.organization_id,
    providerMessageId: "SMkylesynthetic1",
    replyText: "#H7 Yes",
    body: "Yes",
    at: claim.receivedAt,
  };

  it("authorizes an answer in one RPC keyed by Kyle's reply, and no table read", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ out_status: "authorized", out_to_number: "+14785550188", out_outbound_id: "o-1", out_outcome: "authorized" }],
      error: null,
    });

    const result = await store.authorizeHeldAnswer(input);

    expect(result).toEqual({ status: "authorized", to: "+14785550188", outboundId: "o-1" });
    expect(rpc).toHaveBeenCalledWith("desk_authorize_held_answer", {
      p_held_conversation_id: heldConversationRow.id,
      p_organization_id: ticketRow.organization_id,
      p_provider_message_id: "SMkylesynthetic1",
      p_at: claim.receivedAt,
      p_reply_text: "#H7 Yes",
      p_body: "Yes",
    });
    expect(from).not.toHaveBeenCalled();
  });

  it("maps a send naming another conversation, and a reply already logged", async () => {
    const other = storeWith({
      data: [{ out_status: "other_conversation", out_held_conversation_id: "h-2" }],
      error: null,
    });
    expect(await other.store.authorizeHeldAnswer(input)).toEqual({
      status: "other_conversation",
      heldConversationId: "h-2",
    });
    const logged = storeWith({ data: [{ out_status: "duplicate" }], error: null });
    expect(await logged.store.authorizeHeldAnswer(input)).toEqual({ status: "duplicate" });
  });

  it("releases an unconfirmed answer send in one RPC", async () => {
    const { store, rpc } = storeWith({ data: true, error: null });
    await store.releaseHeldAnswer("o-1");
    expect(rpc).toHaveBeenCalledWith("desk_release_held_answer", { p_outbound_id: "o-1" });
  });

  it("lists and settles stale answer sends for the daily backstop", async () => {
    const listed = storeWith({ data: [{ out_outbound_id: "o-1" }, { out_outbound_id: "o-2" }], error: null });
    expect(await listed.store.listStaleHeldAnswers(claim.receivedAt)).toEqual(["o-1", "o-2"]);
    expect(listed.rpc).toHaveBeenCalledWith("desk_list_stale_held_answers", { p_before: claim.receivedAt });

    const settled = storeWith({
      data: [{ out_status: "uncertain", out_held_conversation_id: "h-1", out_state: "answered" }],
      error: null,
    });
    const settleInput = { outboundId: "o-1", before: claim.receivedAt, authorId: "admin-1", at: claim.receivedAt };
    expect(await settled.store.settleStaleHeldAnswer(settleInput)).toEqual({
      status: "uncertain",
      heldConversationId: "h-1",
      state: "answered",
    });
    expect(settled.rpc).toHaveBeenCalledWith("desk_settle_stale_held_answer", {
      p_outbound_id: "o-1",
      p_before: claim.receivedAt,
      p_author_id: "admin-1",
      p_at: claim.receivedAt,
    });
    const answered = storeWith({
      data: [{ out_status: "answered", out_held_conversation_id: "h-1", out_state: "answered" }],
      error: null,
    });
    expect(await answered.store.settleStaleHeldAnswer(settleInput)).toEqual({
      status: "answered",
      heldConversationId: "h-1",
      state: "answered",
    });
    const skipped = storeWith({ data: [{ out_status: "skipped" }], error: null });
    expect(await skipped.store.settleStaleHeldAnswer(settleInput)).toEqual({ status: "skipped" });
    const weird = storeWith({ data: [{ out_status: "uncertain", out_held_conversation_id: null }], error: null });
    await expect(weird.store.settleStaleHeldAnswer(settleInput)).rejects.toThrow();
  });

  it("logs a rejected reply through the fenced RPC; false when another path has it", async () => {
    const outcome = {
      outcome: "rejected" as const,
      reason: "unconfirmed_alert" as const,
      ticketId: null,
      messageId: null,
      heldConversationId: heldConversationRow.id,
    };
    const replyClaim = { providerMessageId: "SMkylesynthetic1", body: "Yes", receivedAt: claim.receivedAt };
    const written = storeWith({ data: true, error: null });
    expect(await written.store.recordRelayReply(replyClaim, outcome)).toBe(true);
    expect(written.rpc).toHaveBeenCalledWith("desk_record_relay_reply", {
      p_provider_message_id: "SMkylesynthetic1",
      p_body: "Yes",
      p_received_at: claim.receivedAt,
      p_outcome: "rejected",
      p_reason: "unconfirmed_alert",
      p_ticket_id: null,
      p_message_id: null,
      p_unmatched_text_id: null,
      p_held_conversation_id: heldConversationRow.id,
      p_outbound_id: null,
    });
    expect(await storeWith({ data: false, error: null }).store.recordRelayReply(replyClaim, outcome)).toBe(false);
    // A refused answer send is settled in the log row's transaction.
    const settling = storeWith({ data: true, error: null });
    await settling.store.recordRelayReply(replyClaim, outcome, { outboundId: "o-1" });
    expect(settling.rpc).toHaveBeenCalledWith(
      "desk_record_relay_reply",
      expect.objectContaining({ p_outbound_id: "o-1" }),
    );
  });

  it("maps a retry to the earlier send and its outcome", async () => {
    const { store } = storeWith({
      data: [
        {
          out_status: "resumed",
          out_to_number: null,
          out_outbound_id: "o-1",
          out_outcome: "sending",
          out_authorized_at: "2026-12-02T15:00:00+00:00",
          out_sending_at: "2026-12-02T15:00:01+00:00",
        },
      ],
      error: null,
    });

    expect(await store.authorizeHeldAnswer(input)).toEqual({
      status: "resumed",
      outboundId: "o-1",
      outcome: "sending",
      authorizedAt: "2026-12-02T15:00:00+00:00",
      sendingAt: "2026-12-02T15:00:01+00:00",
    });
  });

  it.each(["settled", "wrong_client", "no_number", "not_client_number", "texting_off", "opted_out"] as const)(
    "maps %s",
    async (status) => {
      const { store } = storeWith({
        data: [{ out_status: status, out_to_number: null, out_outbound_id: null, out_outcome: null }],
        error: null,
      });
      expect(await store.authorizeHeldAnswer(input)).toEqual({ status });
    },
  );

  it("throws on an unexpected answer", async () => {
    const { store } = storeWith({
      data: [{ out_status: "resumed", out_to_number: null, out_outbound_id: "o-1", out_outcome: "weird" }],
      error: null,
    });
    await expect(store.authorizeHeldAnswer(input)).rejects.toThrow();
  });

  it("lists the held texts of the conversation approved into a Ticket", async () => {
    const results = [
      { data: { id: heldConversationRow.id }, error: null },
      {
        data: [
          {
            id: "ht-1",
            held_conversation_id: heldConversationRow.id,
            from_number: "+14785550188",
            body: "first",
            received_at: "2026-12-02T15:00:00+00:00",
          },
        ],
        error: null,
      },
    ];
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain(results.shift()!)),
    } as unknown as StoreClient);
    expect((await store.listHeldTextsForTicket(ticketRow.id)).map((text) => text.body)).toEqual(["first"]);
    const none = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: null, error: null })),
    } as unknown as StoreClient);
    expect(await none.listHeldTextsForTicket(ticketRow.id)).toEqual([]);
  });

  it("finds an earlier answer send by Kyle's reply", async () => {
    const record: Array<[string, unknown[]]> = [];
    const found = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: { held_conversation_id: heldConversationRow.id }, error: null }, record)),
    } as unknown as StoreClient);
    expect(await found.findHeldAnswerSend("SMkylesynthetic1")).toEqual({
      heldConversationId: heldConversationRow.id,
    });
    expect(record).toContainEqual(["eq", ["relay_provider_message_id", "SMkylesynthetic1"]]);
    const missing = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: null, error: null })),
    } as unknown as StoreClient);
    expect(await missing.findHeldAnswerSend("SMkylesynthetic1")).toBeNull();
  });

  it.each(["already_started", "revoked"] as const)("maps a confirmation of %s", async (status) => {
    const { store } = storeWith({ data: [{ out_status: status, out_to_number: null }], error: null });
    expect(await store.confirmClientText({ outboundId: "o-1", organizationId: ticketRow.organization_id })).toEqual({
      status,
    });
  });

  it("records the answer with its reply in one RPC; null when already logged", async () => {
    const answer = {
      claim: { providerMessageId: "SMkylesynthetic1", body: "#H7 Yes", receivedAt: claim.receivedAt },
      heldConversationId: heldConversationRow.id,
      body: "Yes",
      outboundId: "o-1",
      authorId: "admin-1",
      at: claim.receivedAt,
    };
    const recorded = storeWith({ data: "answered", error: null });
    expect(await recorded.store.answerHeldConversation(answer)).toBe("answered");
    expect(recorded.rpc).toHaveBeenCalledWith("desk_answer_held_conversation", {
      p_provider_message_id: "SMkylesynthetic1",
      p_reply_text: "#H7 Yes",
      p_received_at: claim.receivedAt,
      p_held_conversation_id: heldConversationRow.id,
      p_body: "Yes",
      p_outbound_id: "o-1",
      p_author_id: "admin-1",
      p_author_lookup_failed: false,
      p_at: claim.receivedAt,
    });
    const unknownAuthor = storeWith({ data: "answered", error: null });
    await unknownAuthor.store.answerHeldConversation({ ...answer, authorId: null, authorLookupFailed: true });
    expect(unknownAuthor.rpc).toHaveBeenCalledWith(
      "desk_answer_held_conversation",
      expect.objectContaining({ p_author_id: null, p_author_lookup_failed: true }),
    );
    expect(await storeWith({ data: "held", error: null }).store.answerHeldConversation(answer)).toBe("held");
    expect(await storeWith({ data: "duplicate", error: null }).store.answerHeldConversation(answer)).toBeNull();
  });
});
