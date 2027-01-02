import { describe, expect, it } from "vitest";
import { redactJwts, scrubBreadcrumb, scrubEvent, scrubSpan, scrubText } from "@/lib/sentryScrub";
import { uploadClaimPrefix } from "@/lib/ticketUploads";

// Synthetic data only.
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1cmwiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZw";
const CLAIM = `${uploadClaimPrefix}c3ludGhldGljLWJvZHk.c3ludGhldGljLXNpZw`;
const URL_ = `https://project.supabase.co/storage/v1/object/upload/sign/ticket-attachments/staging/1-a?token=${JWT}`;

function expectClean(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain("c3ludGhldGlj");
  expect(text).not.toContain("opaque-value");
}

describe("Sentry scrubbing of upload URLs and tokens", () => {
  it.each([
    `PUT ${URL_} failed`,
    `upload failed for object/upload/sign/b/staging/1-a?token=opaque-value`,
    `bad token=opaque-value`,
    `invalid ${JWT}`,
    `claim ${CLAIM} refused`,
  ])("scrubs %s", (text) => expectClean(scrubText(text)));

  it("scrubs breadcrumbs, spans and events", () => {
    expectClean(scrubBreadcrumb({ category: "fetch", data: { url: URL_, method: "PUT" } }));
    expectClean(scrubSpan({ name: `PUT ${URL_}`, attributes: { "url.full": URL_, "url.query": `token=${JWT}` } }));
    expectClean(
      scrubEvent({
        message: `failed ${CLAIM}`,
        extra: { uploadUrl: "opaque-value", uploadToken: "opaque-value", signedUrl: "opaque-value", claim: CLAIM },
      }),
    );
  });

  it("leaves ordinary text alone", () => {
    const text = "Ticket upload route error: storage/v1/object/move";
    expect(scrubText(text)).toBe(text);
  });
});

describe("JWT redaction", () => {
  // The pattern the scan replaced; kept as the reference for what is redacted.
  const OLD_JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
  const reference = (text: string) => text.replace(OLD_JWT, "[Filtered]");

  it.each(["eyJ-", "-eyJa"])(
    "handles %j repeated over 160 KB in linear time",
    (unit) => {
      const input = unit.repeat(Math.ceil(160_000 / unit.length));
      const start = performance.now();
      const output = redactJwts(input);
      expect(performance.now() - start).toBeLessThan(1000);
      expect(output).toBe(input);
    },
    30_000,
  );

  it.each([
    [JWT, "[Filtered]"],
    ["x-eyJhbGci.abc.def", "x-[Filtered]"],
    [`(${JWT})`, "([Filtered])"],
    [`sig=${JWT}`, "sig=[Filtered]"],
    ["eyJhbGci.abc.", "[Filtered]"],
    ["eyJhbGci.abc. next", "[Filtered] next"],
    ["xeyJhbGci.abc.def", "xeyJhbGci.abc.def"],
    ["_eyJhbGci.abc.def", "_eyJhbGci.abc.def"],
  ])("scrubs %s", (input, expected) => {
    expect(scrubText(input)).toBe(expected);
    expect(reference(input)).toBe(expected);
  });

  it("matches the old regex on representative inputs", () => {
    const inputs = [
      "",
      "eyJ",
      "eyJ.abc.def",
      "eyJa..def",
      "eyJa.abc",
      "eyJa.abc def.ghi",
      "eyJ-.abc.def",
      "eyJ_.a_b-c.d-e_",
      "eyj.abc.def eyJabc",
      "eyJa.eyJb.eyJc.eyJd.eyJe.f",
      "eyJa.eyJb.eyJc",
      "eyJa.b..eyJc.d.e",
      "eyJa.b.eyJc.d.e",
      "eyJa-eyJb-eyJc.d.e",
      "eyJ-eyJ.d.e",
      "aeyJa-eyJb.c.d",
      "7eyJa.b.c",
      "ZeyJa.b.c",
      "eyJa.b.c.d.e",
      `${JWT} ${JWT},${JWT};${JWT}`,
      `Bearer ${JWT}\n"${JWT}"`,
      `{'t':'${JWT}'}`,
      `https://project.supabase.co/x/${JWT}`,
    ];
    for (const before of ["-", "(", "=", ":", ",", '"', "'", "/", "[", " ", "\t", "é", "—", "😀", "a", "_", "0", "."]) {
      inputs.push(`${before}${JWT}`, `k${before}${JWT}!`);
    }
    for (const input of inputs) expect(scrubText(input), input).toBe(reference(input));
  });

  it("matches the old regex on generated inputs", () => {
    const parts = ["eyJ", "eyJ", "eyJa", "-eyJb", "eyJc.d", ".", ".", ".", ".e", "-", "_", "a", "Z", "7", " ", "(", "=", "é", "e", "yJ"];
    let seed = 20270102;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed >>> 8) % limit;
    };
    let redacted = 0;
    for (let i = 0; i < 5000; i += 1) {
      let input = "";
      const length = 1 + random(24);
      for (let j = 0; j < length; j += 1) input += parts[random(parts.length)];
      const expected = reference(input);
      if (expected !== input) redacted += 1;
      const output = scrubText(input);
      if (output !== expected) expect(output, input).toBe(expected);
    }
    // The generator must produce plenty of both matches and misses.
    expect(redacted).toBeGreaterThan(500);
    expect(redacted).toBeLessThan(4500);
  });
});
