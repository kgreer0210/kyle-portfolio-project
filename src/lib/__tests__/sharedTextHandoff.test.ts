import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { POST } from "@/app/api/share-target/route";
import {
  isShareReference,
  MAX_SHARE_CHUNKS,
  packSharedText,
  SHARE_TTL_SECONDS,
  shareCookieName,
  unpackSharedText,
} from "@/lib/sharedTextHandoff";

const now = new Date("2026-12-02T15:00:00.000Z");
const ref = "0123456789abcdef0123456789abcdef";

function cookieJar(values: string[]) {
  const jar = new Map(values.map((value, index) => [shareCookieName(index), value]));
  return (name: string) => jar.get(name);
}

describe("shared text handoff", () => {
  it("round-trips the text under its reference", () => {
    const text = "Hi Kyle — can you swap the hero photo? 🙏";
    const { values, truncated } = packSharedText(text, ref, now);
    expect(truncated).toBe(false);
    expect(unpackSharedText(ref, cookieJar(values), now)).toEqual({ text, truncated: false });
  });

  it("gives nothing for another reference, an expired share or garbage", () => {
    const { values } = packSharedText("hello", ref, now);
    const later = new Date(now.getTime() + SHARE_TTL_SECONDS * 1000 + 1);
    expect(unpackSharedText("f".repeat(32), cookieJar(values), now)).toBeNull();
    expect(unpackSharedText(ref, cookieJar(values), later)).toBeNull();
    expect(unpackSharedText(ref, cookieJar(["not-base64-json"]), now)).toBeNull();
    expect(unpackSharedText(undefined, cookieJar(values), now)).toBeNull();
    expect(unpackSharedText("../etc", cookieJar(values), now)).toBeNull();
  });

  it("splits a long share across cookies and cuts what can't fit", () => {
    const long = "a".repeat(5000);
    const packed = packSharedText(long, ref, now);
    expect(packed.values.length).toBeLessThanOrEqual(MAX_SHARE_CHUNKS);
    expect(packed.values.every((value) => value.length <= 3600)).toBe(true);
    expect(unpackSharedText(ref, cookieJar(packed.values), now)?.text).toBe(long);

    const emoji = "🙂".repeat(5000);
    const cut = packSharedText(emoji, ref, now);
    expect(cut.truncated).toBe(true);
    expect(cut.values.length).toBeLessThanOrEqual(MAX_SHARE_CHUNKS);
    const unpacked = unpackSharedText(ref, cookieJar(cut.values), now);
    expect(unpacked?.truncated).toBe(true);
    expect(emoji.startsWith(unpacked?.text ?? "x")).toBe(true);
  });
});

describe("POST /api/share-target", () => {
  function share(body: string, headers: Record<string, string> = {}) {
    return POST(
      new NextRequest("https://kygrsolutions.com/api/share-target", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body,
      }),
    );
  }

  it("redirects to the quick-add screen with only an opaque reference", async () => {
    // Sentinels the random reference (32 chars of 0-9a-f) can never contain:
    // each has letters past "f" or a "-", so the check can't fail by chance.
    const title = "ZqxClientNameSentinel";
    const hours = "ZqxHoursSentinel";
    const phone = "478-555-0199";
    const text = `Can you update our hours to ${hours}? Call my Zqx cell at ${phone}`;
    const response = await share(new URLSearchParams({ title, text }).toString(), {
      "sec-fetch-site": "none",
    });

    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.pathname).toBe("/admin/tickets/new");
    const reference = location.searchParams.get("share");
    expect(isShareReference(reference)).toBe(true);
    // The URL is the quick-add screen plus the opaque reference, nothing else.
    expect(location.toString()).toBe(`https://kygrsolutions.com/admin/tickets/new?share=${reference}`);
    // The client's words are nowhere in the URL, encoded or decoded.
    for (const words of [title, hours, phone]) {
      expect(location.toString()).not.toContain(words);
      expect(decodeURIComponent(location.toString())).not.toContain(words);
    }

    const cookies = response.cookies.getAll().filter((cookie) => cookie.value);
    expect(cookies[0]).toMatchObject({ httpOnly: true, path: "/admin/tickets/new", sameSite: "lax" });
    const jar = new Map(cookies.map((cookie) => [cookie.name, cookie.value]));
    expect(unpackSharedText(reference ?? undefined, (name) => jar.get(name), new Date())).toEqual({
      text: `${title}\n\n${text}`,
      truncated: false,
    });
  });

  it("opens an empty quick-add screen when nothing was shared", async () => {
    const response = await share("");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://kygrsolutions.com/admin/tickets/new");
  });

  it("stops reading a streamed body without Content-Length once it passes the cap", async () => {
    const chunk = new TextEncoder().encode("x".repeat(16 * 1024));
    const totalChunks = 64; // 1 MB, far over the 64 KB cap
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("text="));
      },
      pull(controller) {
        pulled += 1;
        if (pulled > totalChunks) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const response = await POST(
      new NextRequest("https://kygrsolutions.com/api/share-target", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: stream,
        duplex: "half",
      } as ConstructorParameters<typeof NextRequest>[1]),
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://kygrsolutions.com/admin/tickets/new");
    expect(response.cookies.getAll().filter((cookie) => cookie.value)).toEqual([]);
    expect(pulled).toBeLessThan(totalChunks);
  });

  it("refuses a cross-site form trying to prefill the screen", async () => {
    const response = await share("text=hi", { "sec-fetch-site": "cross-site" });
    expect(response.status).toBe(403);
    expect(response.cookies.getAll()).toEqual([]);
  });
});
