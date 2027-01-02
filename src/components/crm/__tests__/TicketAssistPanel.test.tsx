// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import TicketAssistPanel from "../TicketAssistPanel";

const message = "My contact form is broken";

async function send(response: Response) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetchMock);
  const user = userEvent.setup();
  render(<TicketAssistPanel draftTitle="" draftDescription="" onApplySummary={() => {}} />);
  await user.click(screen.getByRole("button", { name: /Help me write this/ }));
  const input = screen.getByRole("textbox", { name: "Describe the problem or request" });
  await user.type(input, message);
  await user.click(screen.getByRole("button", { name: "Send" }));
  return { input, fetchMock };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TicketAssistPanel rate limit", () => {
  it("shows the route's message and puts the unsent text back for a retry", async () => {
    const error = "You've sent a lot of messages to the ticket assistant. Please try again in about a minute, or use the form to submit your ticket now.";
    const { input, fetchMock } = await send(Response.json({ error }, { status: 429 }));

    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(input).toHaveValue(message);
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it("explains a 429 that has no JSON body", async () => {
    await send(new Response("Too Many Requests", { status: 429 }));

    expect(await screen.findByText(/try again in a few minutes, or use the form/)).toBeInTheDocument();
  });

  it("still shows other errors as before", async () => {
    const { input } = await send(Response.json({ error: "Unauthorized" }, { status: 401 }));

    expect(await screen.findByText("Unauthorized")).toBeInTheDocument();
    expect(input).toHaveValue("");
  });
});
