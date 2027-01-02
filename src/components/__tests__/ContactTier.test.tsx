// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, type ReactNode } from "react";

vi.mock("@next/third-parties/google", () => ({ sendGAEvent: vi.fn() }));
vi.mock("motion/react", () => {
  const strip = new Set(["initial", "animate", "exit", "transition", "whileHover", "whileTap", "whileInView", "viewport"]);
  const motion = new Proxy(
    {},
    {
      get:
        (_target, tag: string) =>
        ({ children, ...props }: { children?: ReactNode }) =>
          createElement(tag, Object.fromEntries(Object.entries(props).filter(([key]) => !strip.has(key))), children),
    },
  );
  return { motion, useReducedMotion: () => false };
});

import Contact from "../Contact";
import { GENERAL_INQUIRY_SUBJECT } from "@/lib/idxContact";

let tiers: Array<string | null | 503>;
let polls: number;

beforeEach(() => {
  vi.useFakeTimers();
  polls = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/contact") {
      return Response.json({ message: "Thanks!", tier: "medium", tierRef: "ref-1" });
    }
    const tier = tiers[Math.min(polls, tiers.length - 1)];
    polls += 1;
    if (tier === 503) return Response.json({ error: "Tier unavailable" }, { status: 503 });
    return Response.json({ tier });
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function submit() {
  const { container } = render(<Contact initialSubject={GENERAL_INQUIRY_SUBJECT} />);
  const fill = (name: string, value: string) =>
    fireEvent.change(container.querySelector(`[name="${name}"]`)!, { target: { value } });
  fill("name", "Jane");
  fill("email", "jane@example.com");
  fill("subject", GENERAL_INQUIRY_SUBJECT);
  fill("message", "I need a booking site.");
  fireEvent.submit(container.querySelector("form")!);
  await wait(0);
}

describe("contact form tier", () => {
  it("thanks the visitor at once and offers a Consult call when the tier comes back high", async () => {
    tiers = [null, "high"];
    await submit();
    expect(screen.getByText("Thanks!")).toBeTruthy();
    await wait(1500);
    expect(screen.queryByText(/great fit/)).toBeNull();
    await wait(1500);
    expect(screen.getByText(/great fit/)).toBeTruthy();
    await wait(10_000);
    expect(polls).toBe(2);
  });

  it("stops asking when the tier never arrives", async () => {
    tiers = [null];
    await submit();
    await wait(60_000);
    const asked = polls;
    expect(asked).toBeGreaterThan(0);
    await wait(60_000);
    expect(polls).toBe(asked);
    expect(screen.getByText("Thanks!")).toBeTruthy();
  });

  it("still offers a Consult call after a failed poll", async () => {
    tiers = [503, "high"];
    await submit();
    await wait(3000);
    expect(screen.getByText(/great fit/)).toBeTruthy();
  });

  it("stops retrying after unmount", async () => {
    tiers = [503];
    await submit();
    await wait(3000);
    expect(polls).toBe(2);
    cleanup();
    await wait(30_000);
    expect(polls).toBe(2);
  });

  it("stops asking after unmount", async () => {
    tiers = [null];
    await submit();
    cleanup();
    await wait(5000);
    expect(polls).toBe(0);
  });
});
