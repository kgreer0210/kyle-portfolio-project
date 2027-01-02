// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TicketAssistPanel from "../TicketAssistPanel";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const input = () => screen.getByRole("textbox", { name: "Describe the problem or request" });
const send = () => fireEvent.click(screen.getByRole("button", { name: "Send" }));

function ask(text: string) {
  render(<TicketAssistPanel draftTitle="" draftDescription="" onApplySummary={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: /help me write this/i }));
  fireEvent.change(input(), { target: { value: text } });
  send();
}

function cutOff() {
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new TypeError("network error"));
        else controller.enqueue(new TextEncoder().encode("Half an ans"));
        sent = true;
      },
    }),
  );
}

describe("TicketAssistPanel", () => {
  it("shows the assistant's reply", async () => {
    fetchMock.mockResolvedValueOnce(new Response("When did it start?"));
    ask("My site is down");
    expect(await screen.findByText("When did it start?")).toBeInTheDocument();
    expect(input()).toHaveValue("");
  });

  it.each([
    ["an empty reply", () => new Response(""), /didn't answer/i],
    ["a cut-off reply", cutOff, /cut off/i],
    [
      "a server error",
      () => Response.json({ error: "The ticket assistant is temporarily unavailable." }, { status: 500 }),
      /temporarily unavailable/,
    ],
  ])("explains %s and gives the message back", async (_label, failure, message) => {
    fetchMock.mockResolvedValueOnce(failure()).mockResolvedValueOnce(new Response("When did it start?"));
    ask("My site is down");

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(input()).toHaveValue("My site is down");

    send();
    expect(await screen.findByText("When did it start?")).toBeInTheDocument();
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).messages).toEqual([{ role: "user", content: "My site is down" }]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
