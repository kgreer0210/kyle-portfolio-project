// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

import LoggedTicketForm from "../LoggedTicketForm";

const clients = [
  { id: "org-a", name: "Acme" },
  { id: "org-b", name: "Bolt" },
];

/** fetch that answers suggestion requests only when the test says so. */
function pendingSuggestions() {
  const pending: Array<{ text: string; answer: (body: object) => void }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init: RequestInit) => {
      const { text } = JSON.parse(String(init.body)) as { text: string };
      return new Promise<Response>((resolve) => {
        pending.push({ text, answer: (body) => resolve(Response.json(body)) });
      });
    }),
  );
  return pending;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LoggedTicketForm", () => {
  it("discards a shared text's suggestion once Kyle replaces the text", async () => {
    const pending = pendingSuggestions();
    const user = userEvent.setup();
    render(<LoggedTicketForm clients={clients} initialText="Acme: the form is broken" />);

    const textarea = screen.getByLabelText("Client's text");
    await user.clear(textarea);
    await user.type(textarea, "Bolt: swap the logo");

    await act(async () => pending[0].answer({ organizationId: "org-a", title: "Fix the form" }));

    expect(screen.getByLabelText("Client")).toHaveValue("");
    expect(screen.getByLabelText("Title")).toHaveValue("");
  });

  it("applies only the suggestion for the current text", async () => {
    const pending = pendingSuggestions();
    const user = userEvent.setup();
    render(<LoggedTicketForm clients={clients} initialText="" />);
    const textarea = screen.getByLabelText("Client's text");
    const suggest = screen.getByRole("button", { name: "Suggest client and title" });

    await user.type(textarea, "Acme: the form is broken");
    await user.click(suggest);
    await user.clear(textarea);
    await user.type(textarea, "Bolt: swap the logo");
    await user.click(suggest);

    await act(async () => pending[0].answer({ organizationId: "org-a", title: "Fix the form" }));
    expect(screen.getByLabelText("Title")).toHaveValue("");

    await act(async () => pending[1].answer({ organizationId: "org-b", title: "Swap the logo" }));
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue("Swap the logo"));
    expect(screen.getByLabelText("Client")).toHaveValue("org-b");
  });
});
