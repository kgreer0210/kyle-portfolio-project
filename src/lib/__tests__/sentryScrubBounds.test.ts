import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_SCRUBBED_LENGTH,
  redactTextUncapped,
  scrubBreadcrumb,
  scrubEnvelopeHeader,
  scrubEvent,
  scrubSpan,
  scrubText,
} from "@/lib/sentryScrub";
import { SENTRY_DSN, prepareTunnelEnvelope } from "@/lib/sentryTunnel";

function repeatTo(unit: string, length: number): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

function elapsedMs(run: () => void): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

// Inputs that made the old patterns rescan the same run from every start.
const HOSTILE_UNITS = ["a", "a://", "=/", "(/", "a1-", "a1111111", "kygr_share_", "kygr_share_x", "a?b", "1 "];

describe("scrubText cost", () => {
  it("scrubs a 40 KB crafted string quickly", () => {
    const input = "a".repeat(40_000);
    expect(elapsedMs(() => scrubText(input))).toBeLessThan(500);
  });

  it.each(HOSTILE_UNITS)("redacts %j repeated over 200 KB in linear time, without the cap", (unit) => {
    const input = `${repeatTo(unit, 200_000)} ?`;
    expect(elapsedMs(() => redactTextUncapped(input))).toBeLessThan(1000);
  });

  it("prepares a tunnel envelope full of crafted strings quickly", () => {
    const extra = HOSTILE_UNITS.map((unit) => `${repeatTo(unit, 30_000)} ?`);
    const body = `${JSON.stringify({ dsn: SENTRY_DSN })}\n{"type":"event"}\n${JSON.stringify({ extra })}\n`;
    let ok = false;
    const ms = elapsedMs(() => {
      ok = prepareTunnelEnvelope(new TextEncoder().encode(body)).ok;
    });
    expect(ok).toBe(true);
    expect(ms).toBeLessThan(1000);
  });
});

describe("redaction rules", () => {
  it.each([
    ["?share=abc", ""],
    ["#top rest", " rest"],
    ["/x?a=1", "/x"],
    ["see /x/y?a=1&b=2 now", "see /x/y now"],
    ['go "/x#y" or \'/z?w\'', 'go "/x" or \'/z\''],
    ["(/x?a=1) next=/y?b=2", "(/x next=/y"],
    ["at HTTPS://h.example/x?a=1#f.", "at HTTPS://h.example/x"],
    ["app1+x.y-z://h?a", "app1+x.y-z://h"],
    [`${"s".repeat(100)}://h?a`, `${"s".repeat(100)}://h`],
    ["what? /x?a then why?", "what? /x then why?"],
    ["foo?bar(/x?y", "foo?bar(/x"],
    ["a/b?c 12://h?d", "a/b?c 12://h?d"],
    ["kygr_share_text=abc; KYGR_SHARE_a=def&z", "kygr_share_text=[Filtered]; KYGR_SHARE_a=[Filtered]&z"],
    ["kygr_share_kygr_share_x=", "kygr_share_kygr_share_x=[Filtered]"],
    ["kygr_share_text only $&", "kygr_share_text only $&"],
  ])("%s", (input, expected) => {
    expect(scrubText(input)).toBe(expected);
  });
});

describe("string length cap", () => {
  const long = repeatTo("word ", 100_000);

  it("keeps a string at the cap whole", () => {
    const text = long.slice(0, MAX_SCRUBBED_LENGTH);
    expect(scrubText(text)).toBe(text);
  });

  it("caps every scrubbed string", () => {
    const event = scrubEvent({
      message: long,
      transaction: long,
      request: { url: long },
      extra: { list: [long] },
      breadcrumbs: [{ message: long }],
    });
    const span = scrubSpan({ name: long, attributes: { note: { value: long } } });
    const crumb = scrubBreadcrumb({ message: long });
    const header = { trace: { transaction: long } };
    scrubEnvelopeHeader([header]);
    for (const value of [
      scrubText(long),
      event.message,
      event.transaction,
      event.request.url,
      event.extra.list[0],
      event.breadcrumbs[0].message,
      span.name,
      span.attributes.note.value,
      crumb.message,
      header.trace.transaction,
    ]) {
      expect(value.length).toBeLessThanOrEqual(MAX_SCRUBBED_LENGTH);
      expect(value.startsWith("word word ")).toBe(true);
      expect(value.endsWith("...")).toBe(true);
      expect(scrubText(value)).toBe(value);
    }
  });

  it("never leaves part of a phone number at a cut", () => {
    for (let offset = -20; offset < 600; offset += 1) {
      const edge = MAX_SCRUBBED_LENGTH + offset;
      // A long stripped query pulls text near the edge back under the cap.
      for (const prefix of ["", `/x?${"q".repeat(2000)} `]) {
        const input = `${prefix}${repeatTo("w", edge - prefix.length - 1)} (478) 555-0123 ${repeatTo("w", 2000)}`;
        expect(scrubText(input)).not.toMatch(/\(4|478|555/);
      }
    }
  });

  it("does not split a surrogate pair", () => {
    const text = scrubText(`w${"😀".repeat(MAX_SCRUBBED_LENGTH)}`);
    expect(text.slice(0, -3)).toMatch(/^w(?:😀)+$/u);
  });
});

describe("Safari support", () => {
  it("uses no regex lookbehind", () => {
    const source = readFileSync(path.join(process.cwd(), "src/lib/sentryScrub.ts"), "utf8");
    expect(source).not.toMatch(/\(\?<[=!]/);
  });
});
