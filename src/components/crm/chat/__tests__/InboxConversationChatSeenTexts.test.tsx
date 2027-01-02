// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import InboxConversationChat, { type InboxConversationChatProps } from "../InboxConversationChat";

const TICKET = "9a8b7c6d-1111-4222-8333-444455556666";
const seen = { throughId: "cm-1", textCount: 1 };
const props: InboxConversationChatProps = {
  organizationId: "org-1",
  organizationName: "Acme",
  items: [],
  group: { id: "g-1", textCount: 1, pendingCount: 1, pending: true, defaultTitle: "the form is broken" },
  tickets: [{ id: TICKET, number: 12, title: "Contact form", statusLabel: "Done" }],
  sendLabel: "Text (478) …-0101",
  replyNumber: "+14785550101",
  seen,
  disabledReason: null,
};

const fetchMock = vi.fn();
const sent = (n = 0) => JSON.parse(fetchMock.mock.calls[n][1].body);
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const stale = () =>
  new Response(JSON.stringify({ error: "This conversation is out of date.", reason: "stale_view" }), { status: 409 });

beforeEach(() => {
  router.refresh.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => stale());
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("InboxConversationChat: texts the page showed", () => {
  it("sends them with a reply, and on a refusal refreshes and keeps the draft and its request ID", async () => {
    const view = render(<InboxConversationChat {...props} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "On it" } });
    click(props.sendLabel);
    expect(await screen.findByRole("alert")).toHaveTextContent("out of date");
    expect(sent().seen).toEqual(seen);
    expect(router.refresh).toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("On it");

    const fresh = { throughId: "cm-2", textCount: 2 };
    view.rerender(<InboxConversationChat {...props} seen={fresh} />);
    click(props.sendLabel);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sent(1)).toMatchObject({ seen: fresh, requestId: sent().requestId });
  });

  it("shows the still-pending text after a reply", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: true })));
    const view = render(<InboxConversationChat {...props} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "On it" } });
    click(props.sendLabel);
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    const fresh = { throughId: "cm-2", textCount: 2 };
    view.rerender(<InboxConversationChat {...props} seen={fresh} group={{ ...props.group!, textCount: 2 }} />);
    expect(screen.getByText("1 pending text · 2 texts in no Ticket")).toBeInTheDocument();
    click("No reply needed");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sent(1)).toEqual({ pendingGroupId: "g-1", seen: fresh });
  });

  it.each([
    ["No reply needed", () => click("No reply needed")],
    ["Convert", () => { click("Convert to Ticket"); click("Convert"); }],
    ["Add to Ticket", () => {
      click("Add to Ticket");
      fireEvent.change(screen.getByLabelText("Ticket"), { target: { value: TICKET } });
      click("Add");
    }],
  ])("%s sends them and refreshes when refused", async (_name, act) => {
    render(<InboxConversationChat {...props} />);
    act();
    expect(await screen.findByRole("alert")).toHaveTextContent("out of date");
    expect(sent().seen).toEqual(seen);
    expect(router.refresh).toHaveBeenCalled();
  });

  it("keeps the edited title, and the next Convert uses the refreshed texts", async () => {
    const view = render(<InboxConversationChat {...props} />);
    click("Convert to Ticket");
    fireEvent.change(screen.getByLabelText("Ticket title"), { target: { value: "My title" } });
    click("Convert");
    await screen.findByRole("alert");
    const fresh = { throughId: "cm-2", textCount: 2 };
    view.rerender(<InboxConversationChat {...props} seen={fresh} />);
    click("Convert");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sent(1)).toEqual({ pendingGroupId: "g-1", title: "My title", seen: fresh });
  });

  it("still shows the refusal when the refresh removes that group", async () => {
    const view = render(<InboxConversationChat {...props} />);
    click("Convert to Ticket");
    click("Convert");
    await screen.findByRole("alert");
    view.rerender(<InboxConversationChat {...props} group={null} />);
    expect(screen.getByRole("alert")).toHaveTextContent("out of date");
  });
});
