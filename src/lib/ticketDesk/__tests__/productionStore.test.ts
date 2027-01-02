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

describe("Supabase ticket store: receiveClientTextIntake", () => {
  const intake = {
    claim,
    organizationId: ticketRow.organization_id,
    toNumber: "+14787775799",
    body: "Synthetic body",
  };

  it("joins in one RPC and returns the Ticket it joined, with no separate read", async () => {
    const { store, rpc, from } = storeWith({
      data: [
        {
          out_status: "joined",
          out_ticket: ticketRow,
          out_previous_status: "waiting_on_client",
          out_message_id: "m-1",
          out_conversation_message_id: "cm-1",
          out_pending_group_id: null,
        },
      ],
      error: null,
    });

    const result = await store.receiveClientTextIntake(intake);

    expect(result).toEqual({
      status: "joined",
      ticket: expect.objectContaining({ id: ticketRow.id, number: 42, organizationName: "Acme" }),
      previousStatus: "waiting_on_client",
      messageId: "m-1",
      conversationMessageId: "cm-1",
    });
    expect(rpc).toHaveBeenCalledWith("desk_receive_client_text", {
      p_provider_message_id: claim.providerMessageId,
      p_from_number: claim.fromNumber,
      p_to_number: "+14787775799",
      p_received_at: claim.receivedAt,
      p_organization_id: ticketRow.organization_id,
      p_body: "Synthetic body",
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(from).not.toHaveBeenCalled();
  });

  it("maps a Pending text to its conversation message and group", async () => {
    const { store } = storeWith({
      data: [
        {
          out_status: "pending",
          out_ticket: null,
          out_previous_status: null,
          out_message_id: null,
          out_conversation_message_id: "cm-2",
          out_pending_group_id: "g-1",
        },
      ],
      error: null,
    });

    expect(await store.receiveClientTextIntake(intake)).toEqual({
      status: "pending",
      conversationMessageId: "cm-2",
      pendingGroupId: "g-1",
    });
  });

  it.each(["duplicate", "rerouted"] as const)("maps %s", async (status) => {
    const { store } = storeWith({ data: [{ out_status: status }], error: null });
    expect(await store.receiveClientTextIntake(intake)).toEqual({ status });
  });

  it("throws on an unknown answer or an error, carrying no database message", async () => {
    const { store } = storeWith({ data: [], error: null });
    await expect(store.receiveClientTextIntake(intake)).rejects.toThrow(/^receive client text failed$/);
    const { store: failing } = storeWith({ data: null, error: { message: "Synthetic +14785550188", code: "XX000" } });
    await expect(failing.receiveClientTextIntake(intake)).rejects.not.toThrow(/14785550188/);
  });
});

describe("Supabase ticket store: assignUnmatchedTexts", () => {
  it("assignUnmatchedTexts moves the texts in one RPC and maps its answer, with no table read", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ out_status: "assigned", out_saved_contact: true, out_moved: 2, out_pending_group_id: "g-1" }],
      error: null,
    });

    const result = await store.assignUnmatchedTexts({
      unmatchedTextId: "u-1",
      organizationId: ticketRow.organization_id,
      contactName: "Jane",
      at: claim.receivedAt,
    });

    expect(result).toEqual({ status: "assigned", savedContact: true, moved: 2, pendingGroupId: "g-1" });
    expect(rpc).toHaveBeenCalledWith("desk_assign_unmatched_texts_to_conversation", {
      p_unmatched_text_id: "u-1",
      p_organization_id: ticketRow.organization_id,
      p_contact_name: "Jane",
      p_at: claim.receivedAt,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(from).not.toHaveBeenCalled();
  });

  it("assignUnmatchedTexts maps the RPC's refusals", async () => {
    const input = { unmatchedTextId: "u-1", organizationId: "o", contactName: "Jane", at: claim.receivedAt };
    for (const [status, expected] of [
      ["assigned_already", { status: "already_resolved", outcome: "assigned" }],
      ["ignored_already", { status: "already_resolved", outcome: "ignored" }],
      ["number_taken", { status: "number_taken" }],
      ["not_found", { status: "not_found" }],
    ] as const) {
      const { store } = storeWith({
        data: [{ out_status: status, out_saved_contact: false, out_moved: 0, out_pending_group_id: null }],
        error: null,
      });
      expect(await store.assignUnmatchedTexts(input)).toEqual(expected);
    }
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
  for (const method of ["insert", "update", "delete", "select", "eq", "in", "is", "or", "gte", "lt", "order", "limit"]) {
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
  it("logs an alert as pending before the send, and finishes only a pending one", async () => {
    const record: Array<[string, unknown[]]> = [];
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: { id: "alert-1" }, error: null }, record)),
    } as unknown as StoreClient);

    expect(
      await store.startRelayAlert({ ticketId: "t1", messageId: null, body: "b", sentAt: "2026-12-02T15:00:00.000Z" }),
    ).toBe("alert-1");
    expect(record[0]).toEqual(["insert", [expect.objectContaining({ pending: true, provider_message_id: null })]]);
    await store.startRelayAlert({
      ticketId: null,
      conversationMessageId: "cm-1",
      messageId: null,
      body: "b",
      sentAt: "2026-12-02T15:00:00.000Z",
    });
    expect(record).toContainEqual([
      "insert",
      [expect.objectContaining({ ticket_id: null, conversation_message_id: "cm-1" })],
    ]);
    await store.finishRelayAlert("alert-1", "SM1");
    expect(record).toContainEqual(["update", [{ provider_message_id: "SM1", pending: false }]]);
    expect(record).toContainEqual(["eq", ["pending", true]]);
  });
});

describe("Supabase ticket store: Inbox quick replies and No reply needed", () => {
  const start = {
    organizationId: ticketRow.organization_id,
    requestId: "33333333-3333-4333-8333-333333333333",
    body: "Synthetic reply",
    authorId: "44444444-4444-4444-8444-444444444444",
    expectedTo: "+14785550188",
    fromNumber: "+14787775799",
    at: claim.receivedAt,
  };

  it("claims a reply in one RPC, with no table read", async () => {
    const { store, rpc, from } = storeWith({
      data: [
        { out_status: "claimed", out_conversation_message_id: "cm-9", out_to_number: "+14785550188", out_provider_message_id: null },
      ],
      error: null,
    });

    expect(await store.startConversationReply(start)).toEqual({
      status: "claimed",
      conversationMessageId: "cm-9",
      to: "+14785550188",
    });
    expect(rpc).toHaveBeenCalledWith("desk_start_conversation_reply", {
      p_organization_id: start.organizationId,
      p_request_id: start.requestId,
      p_body: start.body,
      p_author_id: start.authorId,
      p_at: start.at,
      p_expected_to: start.expectedTo,
      p_from_number: start.fromNumber,
      p_seen_through_id: null,
      p_seen_count: null,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(from).not.toHaveBeenCalled();
  });

  it("maps a double-submit and every refusal", async () => {
    const answers = [
      [
        { out_status: "duplicate", out_conversation_message_id: "cm-9", out_to_number: "+14785550188", out_provider_message_id: "SM9", out_send_state: "sent" },
        { status: "duplicate", conversationMessageId: "cm-9", to: "+14785550188", providerMessageId: "SM9", sendState: "sent" },
      ],
      [
        { out_status: "duplicate", out_conversation_message_id: "cm-9", out_to_number: "+14785550188", out_provider_message_id: null, out_send_state: "in_flight" },
        { status: "duplicate", conversationMessageId: "cm-9", to: "+14785550188", providerMessageId: null, sendState: "in_flight" },
      ],
      [{ out_status: "conflict" }, { status: "conflict" }],
      [{ out_status: "number_changed", out_to_number: "+14785550199" }, { status: "number_changed", to: "+14785550199" }],
      [{ out_status: "no_number" }, { status: "no_number" }],
      [{ out_status: "opted_out", out_to_number: "+14785550188" }, { status: "opted_out", to: "+14785550188" }],
      [{ out_status: "texting_off", out_to_number: "+14785550188" }, { status: "texting_off", to: "+14785550188" }],
    ] as const;
    for (const [row, expected] of answers) {
      const { store } = storeWith({ data: [row], error: null });
      expect(await store.startConversationReply(start)).toEqual(expected);
    }
  });

  it("throws on an unknown answer or an error, carrying no database message", async () => {
    const { store } = storeWith({ data: [], error: null });
    await expect(store.startConversationReply(start)).rejects.toThrow();
    const failing = storeWith({ data: null, error: { message: "secret detail +14785550188", code: "XX000" } });
    await expect(failing.store.startConversationReply(start)).rejects.not.toThrow(/secret|\+1478/);
  });

  it("finishes a reply in one RPC", async () => {
    const { store, rpc } = storeWith({ data: null, error: null });
    await store.finishConversationReply({
      conversationMessageId: "cm-9",
      outcome: "sent",
      providerMessageId: "SM9",
      at: claim.receivedAt,
    });
    expect(rpc).toHaveBeenCalledWith("desk_finish_conversation_reply", {
      p_conversation_message_id: "cm-9",
      p_outcome: "sent",
      p_provider_message_id: "SM9",
      p_at: claim.receivedAt,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it.each(["archived", "already_handled", "not_found"] as const)("archives a pending group: %s", async (answer) => {
    const { store, rpc } = storeWith({ data: answer, error: null });
    expect(await store.archivePendingGroup({ organizationId: "o", pendingGroupId: "g" })).toBe(answer);
    expect(rpc).toHaveBeenCalledWith("desk_archive_pending_group", {
      p_organization_id: "o",
      p_pending_group_id: "g",
      p_seen_through_id: null,
      p_seen_count: null,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe("Supabase ticket store: claimKylePhoneText", () => {
  const kyleClaim = {
    providerMessageId: "SMkyle1",
    fromNumber: "+14785550199",
    receivedAt: "2026-12-02T15:00:00.000Z",
  };

  it("inserts the claim alone into inbound_texts, linked to nothing", async () => {
    const record: Array<[string, unknown[]]> = [];
    const from = vi.fn(() => chain({ data: null, error: null }, record));
    const store = createSupabaseTicketStore({ from } as unknown as StoreClient);

    expect(await store.claimKylePhoneText(kyleClaim)).toBe(true);
    expect(from).toHaveBeenCalledWith("inbound_texts");
    expect(record).toEqual([
      [
        "insert",
        [{ provider_message_id: "SMkyle1", from_number: "+14785550199", received_at: kyleClaim.receivedAt }],
      ],
    ]);
  });

  it("reports a claimed MessageSid (a retried webhook) as false", async () => {
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: null, error: { code: "23505", message: "duplicate" } })),
    } as unknown as StoreClient);
    expect(await store.claimKylePhoneText(kyleClaim)).toBe(false);
  });

  it("throws on any other error, carrying no database message", async () => {
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: null, error: { code: "42501", message: "+14785550188" } })),
    } as unknown as StoreClient);
    await expect(store.claimKylePhoneText(kyleClaim)).rejects.toThrow(/^claim Kyle's phone text failed$/);
  });
});

describe("Supabase ticket store: listUnfinishedTicketFollowUps", () => {
  it("lists assignment and convert follow-ups, never a retired split", async () => {
    const record: Array<[string, unknown[]]> = [];
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: [{ ticket_id: "t1" }], error: null }, record)),
    } as unknown as StoreClient);

    expect(await store.listUnfinishedTicketFollowUps(7)).toEqual(["t1"]);
    expect(record).toContainEqual(["in", ["kind", ["assignment", "convert"]]]);
  });
});

describe("Supabase ticket store: staged delivery statuses", () => {
  it("deletes the statuses staged before the cutoff and counts them", async () => {
    const record: Array<[string, unknown[]]> = [];
    const from = vi.fn(() => chain({ data: null, error: null, count: 3 } as never, record));
    const store = createSupabaseTicketStore({ from } as unknown as StoreClient);

    expect(await store.deleteStagedTextDeliveriesBefore("2026-11-27T12:00:00.000Z")).toBe(3);
    expect(from).toHaveBeenCalledWith("text_delivery_early_statuses");
    expect(record).toContainEqual(["delete", [{ count: "exact" }]]);
    expect(record).toContainEqual(["lt", ["created_at", "2026-11-27T12:00:00.000Z"]]);
  });

  it("throws on an error, carrying no database message", async () => {
    const from = vi.fn(() => chain({ data: null, error: { message: "secret +14785550188", code: "XX000" } }));
    const store = createSupabaseTicketStore({ from } as unknown as StoreClient);
    await expect(store.deleteStagedTextDeliveriesBefore("2026-11-27T12:00:00.000Z")).rejects.not.toThrow(/secret/);
  });
});

describe("Supabase ticket store: Convert to Ticket and Add to Ticket", () => {
  it("lists a pending group's texts oldest first, ties broken by id", async () => {
    const record: Array<[string, unknown[]]> = [];
    const store = createSupabaseTicketStore({
      from: vi.fn(() => chain({ data: [], error: null }, record)),
    } as unknown as StoreClient);

    await store.listPendingGroupTexts({ organizationId: "o", pendingGroupId: "g" });

    expect(record.filter(([method]) => method === "order")).toEqual([
      ["order", ["created_at", { ascending: true }]],
      ["order", ["id", { ascending: true }]],
    ]);
  });

  const group = { organizationId: "o", pendingGroupId: "g" };

  it("converts a pending group in one RPC that returns the new Ticket", async () => {
    const { store, rpc, from } = storeWith({
      data: [{ out_status: "converted", out_ticket: ticketRow, out_ticket_id: ticketRow.id }],
      error: null,
    });
    const result = await store.convertPendingGroup({ ...group, title: "Form", at: claim.receivedAt });
    expect(result).toMatchObject({ status: "converted", ticket: { id: ticketRow.id, number: 42, organizationName: "Acme" } });
    expect(rpc).toHaveBeenCalledWith("desk_convert_pending_texts", {
      p_organization_id: "o",
      p_pending_group_id: "g",
      p_title: "Form",
      p_at: claim.receivedAt,
      p_seen_through_id: null,
      p_seen_count: null,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(from).not.toHaveBeenCalled();
  });

  it("reads a convert's other answers, and throws on an unknown one without database detail", async () => {
    const answers = [
      [{ out_status: "already_in_ticket", out_ticket_id: "t9" }, { status: "already_in_ticket", ticketId: "t9" }],
      [{ out_status: "not_found" }, { status: "not_found" }],
    ] as const;
    for (const [row, expected] of answers) {
      const { store } = storeWith({ data: [row], error: null });
      expect(await store.convertPendingGroup({ ...group, title: "x", at: claim.receivedAt })).toEqual(expected);
    }
    const { store } = storeWith({ data: [], error: null });
    await expect(store.convertPendingGroup({ ...group, title: "x", at: claim.receivedAt })).rejects.toThrow();
    const failing = storeWith({ data: null, error: { message: "secret +14785550188", code: "XX000" } });
    await expect(
      failing.store.convertPendingGroup({ ...group, title: "x", at: claim.receivedAt }),
    ).rejects.not.toThrow(/secret|\+1478/);
  });

  it("attaches a pending group in one RPC that returns the Ticket and its state before", async () => {
    const { store, rpc } = storeWith({
      data: [{ out_status: "attached", out_ticket: { ...ticketRow, status: "done" }, out_previous_status: "done" }],
      error: null,
    });
    const result = await store.attachPendingGroup({ ...group, ticketId: ticketRow.id, at: claim.receivedAt });
    expect(result).toMatchObject({ status: "attached", previousStatus: "done", ticket: { id: ticketRow.id } });
    expect(rpc).toHaveBeenCalledWith("desk_attach_pending_texts", {
      p_organization_id: "o",
      p_pending_group_id: "g",
      p_ticket_id: ticketRow.id,
      p_at: claim.receivedAt,
      p_seen_through_id: null,
      p_seen_count: null,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("reads an attach's other answers", async () => {
    const answers = [
      [{ out_status: "already_in_ticket", out_ticket_id: "t9" }, { status: "already_in_ticket", ticketId: "t9" }],
      [{ out_status: "not_found" }, { status: "not_found" }],
      [{ out_status: "ticket_not_found" }, { status: "ticket_not_found" }],
    ] as const;
    for (const [row, expected] of answers) {
      const { store } = storeWith({ data: [row], error: null });
      expect(await store.attachPendingGroup({ ...group, ticketId: "t", at: claim.receivedAt })).toEqual(expected);
    }
  });
});

describe("Supabase ticket store: delivery status and Try again (#189)", () => {
  it.each(["applied", "stale", "staged"] as const)("applies a status callback in one RPC: %s", async (answer) => {
    const { store, rpc, from } = storeWith({ data: answer, error: null });
    expect(
      await store.applyTextDeliveryStatus({
        providerMessageId: "SM9",
        status: "undelivered",
        errorCode: "30003",
        at: claim.receivedAt,
      }),
    ).toBe(answer);
    expect(rpc).toHaveBeenCalledWith("desk_record_text_delivery", {
      p_provider_message_id: "SM9",
      p_status: "undelivered",
      p_error_code: "30003",
      p_at: claim.receivedAt,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(from).not.toHaveBeenCalled();
  });

  it("throws on an unknown callback answer, carrying no database message", async () => {
    const { store } = storeWith({ data: "weird", error: null });
    const input = { providerMessageId: "SM9", status: "sent" as const, errorCode: null, at: claim.receivedAt };
    await expect(store.applyTextDeliveryStatus(input)).rejects.toThrow();
    const failing = storeWith({ data: null, error: { message: "secret +14785550188", code: "XX000" } });
    await expect(failing.store.applyTextDeliveryStatus(input)).rejects.not.toThrow(/secret|\+1478/);
  });

  it("records a Ticket reply's text and its email fallback in one RPC each", async () => {
    const { store, rpc, from } = storeWith({ data: null, error: null });
    const reply = {
      ticketId: "t-1",
      ticketMessageId: "m-1",
      organizationId: "o-1",
      body: "Fixed.",
      authorId: "a-1",
      at: claim.receivedAt,
    };
    await store.recordTicketReplyText({ ...reply, outboundId: "ob-1", providerMessageId: "SM1", fromNumber: "+14787775799" });
    await store.recordTicketReplyEmailFallback(reply);
    expect(rpc).toHaveBeenCalledWith("desk_record_ticket_reply_text", {
      p_outbound_id: "ob-1",
      p_provider_message_id: "SM1",
      p_ticket_id: "t-1",
      p_ticket_message_id: "m-1",
      p_organization_id: "o-1",
      p_body: "Fixed.",
      p_author_id: "a-1",
      p_at: claim.receivedAt,
      p_from_number: "+14787775799",
    });
    expect(rpc).toHaveBeenCalledWith("desk_record_ticket_reply_email_fallback", {
      p_ticket_id: "t-1",
      p_ticket_message_id: "m-1",
      p_organization_id: "o-1",
      p_body: "Fixed.",
      p_author_id: "a-1",
      p_at: claim.receivedAt,
    });
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(from).not.toHaveBeenCalled();
  });

  it("claims a Try again in one RPC and maps every answer", async () => {
    const input = {
      organizationId: "o-1",
      conversationMessageId: "cm-1",
      authorId: "a-1",
      fromNumber: "+14787775799",
      at: claim.receivedAt,
    };
    const answers = [
      [
        { out_status: "claimed", out_conversation_message_id: "cm-2", out_to_number: "+14785550188", out_body: "Hi" },
        { status: "claimed", conversationMessageId: "cm-2", to: "+14785550188", body: "Hi" },
      ],
      [
        { out_status: "duplicate", out_conversation_message_id: "cm-2", out_send_state: "unknown" },
        { status: "duplicate", conversationMessageId: "cm-2", sendState: "unknown" },
      ],
      [{ out_status: "not_found" }, { status: "not_found" }],
      [{ out_status: "not_failed" }, { status: "not_failed" }],
      [{ out_status: "no_number" }, { status: "no_number" }],
      [{ out_status: "opted_out", out_to_number: "+14785550188" }, { status: "opted_out", to: "+14785550188" }],
      [{ out_status: "texting_off", out_to_number: "+14785550188" }, { status: "texting_off", to: "+14785550188" }],
    ] as const;
    for (const [row, expected] of answers) {
      const { store, rpc } = storeWith({ data: [row], error: null });
      expect(await store.startTextRetry(input)).toEqual(expected);
      expect(rpc).toHaveBeenCalledWith("desk_start_text_retry", {
        p_organization_id: "o-1",
        p_conversation_message_id: "cm-1",
        p_author_id: "a-1",
        p_at: claim.receivedAt,
        p_from_number: "+14787775799",
      });
      expect(rpc).toHaveBeenCalledTimes(1);
    }
    const { store } = storeWith({ data: [], error: null });
    await expect(store.startTextRetry(input)).rejects.toThrow();
  });

  it("re-checks a claimed reply or Try again in one RPC and maps every answer", async () => {
    const input = { conversationMessageId: "cm-2", organizationId: "o-1" };
    const answers = [
      [{ out_status: "confirmed", out_to_number: "+14785550188" }, { status: "confirmed", to: "+14785550188" }],
      [{ out_status: "no_number", out_to_number: null }, { status: "no_number" }],
      [{ out_status: "texting_off", out_to_number: null }, { status: "texting_off" }],
      [{ out_status: "opted_out", out_to_number: null }, { status: "opted_out" }],
      [{ out_status: "not_found", out_to_number: null }, { status: "not_found" }],
      [{ out_status: "not_retryable", out_to_number: null }, { status: "not_retryable" }],
    ] as const;
    for (const [row, expected] of answers) {
      const { store, rpc, from } = storeWith({ data: [row], error: null });
      expect(await store.confirmConversationText(input)).toEqual(expected);
      expect(rpc).toHaveBeenCalledWith("desk_confirm_conversation_text", {
        p_conversation_message_id: "cm-2",
        p_organization_id: "o-1",
      });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(from).not.toHaveBeenCalled();
    }
    const { store } = storeWith({ data: [{ out_status: "confirmed", out_to_number: null }], error: null });
    await expect(store.confirmConversationText(input)).rejects.toThrow();
    const failing = storeWith({ data: null, error: { message: "secret +14785550188", code: "XX000" } });
    await expect(failing.store.confirmConversationText(input)).rejects.not.toThrow(/secret|\+1478/);
  });
});
