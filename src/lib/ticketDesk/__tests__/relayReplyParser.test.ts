import { describe, expect, it } from "vitest";
import { parseRelayReply } from "@/lib/ticketDesk/rules";

describe("Relay reply parser", () => {
  it("recognises a bare #ok as approving the latest held-text alert", () => {
    expect(parseRelayReply("#ok")).toEqual({ kind: "approve", heldNumber: null, body: "" });
    expect(parseRelayReply("  #OK ")).toEqual({ kind: "approve", heldNumber: null, body: "" });
  });

  it("recognises #ok with words for the client", () => {
    expect(parseRelayReply("#ok yes, I'll swap it tomorrow")).toEqual({
      kind: "approve",
      heldNumber: null,
      body: "yes, I'll swap it tomorrow",
    });
    // "Hello" is a word, not a held conversation number.
    expect(parseRelayReply("#ok Hello there")).toEqual({
      kind: "approve",
      heldNumber: null,
      body: "Hello there",
    });
  });

  it("recognises #ok H7 with and without words", () => {
    expect(parseRelayReply("#ok H7")).toEqual({ kind: "approve", heldNumber: 7, body: "" });
    expect(parseRelayReply("#Ok h7 yes, I'll swap it tomorrow")).toEqual({
      kind: "approve",
      heldNumber: 7,
      body: "yes, I'll swap it tomorrow",
    });
    expect(parseRelayReply("#ok, H12: on it")).toEqual({ kind: "approve", heldNumber: 12, body: "on it" });
  });

  it("recognises #H7 replies and #H7 IGNORE", () => {
    expect(parseRelayReply("#H7 we're open till 5")).toEqual({
      kind: "held",
      heldNumber: 7,
      body: "we're open till 5",
      ignore: false,
    });
    expect(parseRelayReply("#h7: thanks!")).toEqual({
      kind: "held",
      heldNumber: 7,
      body: "thanks!",
      ignore: false,
    });
    expect(parseRelayReply("#H7 IGNORE")).toEqual({ kind: "held", heldNumber: 7, body: "IGNORE", ignore: true });
    expect(parseRelayReply("#h7 ignore.")).toEqual({ kind: "held", heldNumber: 7, body: "ignore.", ignore: true });
  });

  it("leaves #12, #new, IGNORE and plain replies as they were", () => {
    expect(parseRelayReply("#12 on it")).toEqual({ kind: "number", number: 12, body: "on it" });
    expect(parseRelayReply("#new split this")).toEqual({ kind: "new", body: "split this" });
    expect(parseRelayReply("IGNORE")).toEqual({ kind: "latest", body: "IGNORE" });
    expect(parseRelayReply("ok sounds good")).toEqual({ kind: "latest", body: "ok sounds good" });
    expect(parseRelayReply("#okay then")).toEqual({ kind: "latest", body: "#okay then" });
    expect(parseRelayReply("#Hey")).toEqual({ kind: "latest", body: "#Hey" });
  });
});
