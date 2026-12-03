import { describe, expect, it, vi } from "vitest";
import {
  parseLoggedTicketInput,
  sharedTextFromParams,
  suggestLoggedTicket,
  type SuggestionClient,
} from "@/lib/loggedTicketSuggestion";

const clients: SuggestionClient[] = [
  { id: "org-acme", name: "Acme Plumbing", contactNames: ["Jane Doe"] },
  { id: "org-bolt", name: "Bolt Electric", contactNames: ["Sam Bolt", "Ria Bolt"] },
];

const text = "Hey Kyle it's Sam, can you swap the hero photo on the homepage?";

describe("sharedTextFromParams", () => {
  it("joins the shared title, text and link, skipping blanks and repeats", () => {
    expect(
      sharedTextFromParams({ title: " ", text: `  ${text}  `, url: "https://bolt.example/home" }),
    ).toBe(`${text}\n\nhttps://bolt.example/home`);
    expect(sharedTextFromParams({ title: text, text })).toBe(text);
  });

  it("reads the first value of repeated query params and ignores missing ones", () => {
    expect(sharedTextFromParams({ text: [text, "other"], url: undefined })).toBe(text);
    expect(sharedTextFromParams({})).toBe("");
  });
});

describe("suggestLoggedTicket", () => {
  it("uses the model's client and title when the client is one of Kyle's", async () => {
    const suggestion = await suggestLoggedTicket(text, clients, async () => ({
      client_id: "org-bolt",
      title: "Swap the homepage hero photo",
    }));

    expect(suggestion).toEqual({
      organizationId: "org-bolt",
      title: "Swap the homepage hero photo",
    });
  });

  it("lists every client and contact for the model, with the shared text", async () => {
    let prompt = "";
    await suggestLoggedTicket(text, clients, async (input) => {
      prompt = input;
      return { client_id: "", title: "" };
    });

    expect(prompt).toContain("org-acme: Acme Plumbing (contacts: Jane Doe)");
    expect(prompt).toContain("org-bolt: Bolt Electric (contacts: Sam Bolt, Ria Bolt)");
    expect(prompt).toContain(text);
  });

  it("suggests no client when the model names one that isn't Kyle's", async () => {
    const suggestion = await suggestLoggedTicket(text, clients, async () => ({
      client_id: "org-made-up",
      title: "Swap the hero photo",
    }));

    expect(suggestion.organizationId).toBeNull();
  });

  it("falls back to the text's first line as the title when the model gives none", async () => {
    const suggestion = await suggestLoggedTicket(
      "Site is down!!\nPlease call me",
      clients,
      async () => ({ client_id: "org-acme", title: "   " }),
    );

    expect(suggestion).toEqual({ organizationId: "org-acme", title: "Site is down!!" });
  });

  it("falls back without AI when the model is unavailable or fails", async () => {
    const long = "a".repeat(150);

    await expect(suggestLoggedTicket(long, clients, null)).resolves.toEqual({
      organizationId: null,
      title: `${"a".repeat(79)}…`,
    });
    await expect(
      suggestLoggedTicket(text, clients, async () => {
        throw new Error("rate limited");
      }),
    ).resolves.toEqual({ organizationId: null, title: text });
  });

  it("falls back when the model doesn't answer before the deadline", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const pending = suggestLoggedTicket(
        text,
        clients,
        (_prompt, abortSignal) => {
          signal = abortSignal;
          return new Promise(() => {});
        },
        { timeoutMs: 1000 },
      );
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toEqual({ organizationId: null, title: text });
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never logs the shared text or contact names when the model fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = Object.assign(new Error(`Bad request: ${text} Jane Doe`), {
      name: "AI_APICallError",
      statusCode: 400,
      requestBodyValues: { prompt: text },
    });

    await suggestLoggedTicket(text, clients, async () => {
      throw failure;
    });

    const logged = JSON.stringify(error.mock.calls, (_key, value) =>
      value instanceof Error ? { ...value, message: value.message } : value,
    );
    expect(logged).not.toContain("hero photo");
    expect(logged).not.toContain("Jane Doe");
    expect(logged).toContain("AI_APICallError");
    expect(logged).toContain("400");
    error.mockRestore();
  });

  it("caps the model's title at the ticket title limit", async () => {
    const suggestion = await suggestLoggedTicket(text, clients, async () => ({
      client_id: "org-acme",
      title: "b".repeat(300),
    }));

    expect(suggestion.title).toHaveLength(200);
  });

  it("does not call the model for an empty share", async () => {
    let called = false;
    const suggestion = await suggestLoggedTicket("  ", clients, async () => {
      called = true;
      return { client_id: "org-acme", title: "x" };
    });

    expect(called).toBe(false);
    expect(suggestion).toEqual({ organizationId: null, title: "" });
  });
});

describe("parseLoggedTicketInput", () => {
  const ORG = "6f1c2a52-6a52-4d0c-9a5e-3c4c7f9b2d11";
  const valid = { organizationId: ORG, title: " Swap the hero photo ", sharedText: ` ${text} ` };

  it("accepts a client, title and shared text, trimmed", () => {
    expect(parseLoggedTicketInput(valid)).toEqual({
      ok: true,
      value: { organizationId: ORG, title: "Swap the hero photo", sharedText: text },
    });
  });

  it("rejects a missing client, title or text, and over-long fields", () => {
    for (const body of [
      null,
      { ...valid, organizationId: "" },
      { ...valid, organizationId: "org-acme" },
      { ...valid, title: "  " },
      { ...valid, sharedText: 42 },
      { ...valid, title: "t".repeat(201) },
      { ...valid, sharedText: "s".repeat(5001) },
    ]) {
      expect(parseLoggedTicketInput(body)).toMatchObject({ ok: false });
    }
  });
});
