// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import HeldTextActions from "@/app/admin/tickets/held/HeldTextActions";

const HELD = "0d9b0c55-3b7f-4a8e-8d9a-1b2c3d4e5f60";
const fetchMock = vi.fn();

function respond(status: number, body: unknown) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  router.push.mockReset();
  router.refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("held-text Approve and Ignore", () => {
  it("approves through the admin route and opens the new Ticket", async () => {
    respond(201, { ticketId: "ticket-1" });
    render(<HeldTextActions heldConversationId={HELD} label="H7" />);

    await userEvent.click(screen.getByRole("button", { name: "Approve H7" }));

    expect(fetchMock).toHaveBeenCalledWith(`/api/admin/held-texts/${HELD}/approve`, { method: "POST" });
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/admin/tickets/ticket-1"));
  });

  it("ignores through the admin route and refreshes the list", async () => {
    respond(200, { ok: true });
    render(<HeldTextActions heldConversationId={HELD} label="H7" />);

    await userEvent.click(screen.getByRole("button", { name: "Ignore H7" }));

    expect(fetchMock).toHaveBeenCalledWith(`/api/admin/held-texts/${HELD}/ignore`, { method: "POST" });
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  });

  it("shows why a settled conversation wasn't changed and refreshes to its state", async () => {
    respond(409, { error: "That held text was already answered." });
    render(<HeldTextActions heldConversationId={HELD} label="H7" />);

    await userEvent.click(screen.getByRole("button", { name: "Approve H7" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("That held text was already answered.");
    expect(router.push).not.toHaveBeenCalled();
    expect(router.refresh).toHaveBeenCalled();
  });
});

describe("held-text tab: server-rendered and Safari-safe", () => {
  const dir = join(__dirname, "..");
  const page = readFileSync(join(dir, "page.tsx"), "utf8");
  const actions = readFileSync(join(dir, "HeldTextActions.tsx"), "utf8");

  it("renders the list on the server, behind the admin check", () => {
    expect(page).not.toMatch(/^\s*["']use client["']/m);
    expect(page).toContain("requireAdminUser()");
  });

  it("uses no browser API that Safari lacks or gates", () => {
    // Only fetch and the router: nothing Safari is missing or puts behind a flag.
    for (const api of ["requestIdleCallback", "showOpenFilePicker", "navigator.vibrate", "Notification", "BroadcastChannel", "showPicker", "scheduler."]) {
      expect(actions).not.toContain(api);
    }
  });
});
