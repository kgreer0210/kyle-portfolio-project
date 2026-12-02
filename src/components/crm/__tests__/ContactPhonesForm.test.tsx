// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import ContactPhonesForm from "../ContactPhonesForm";

const saved = [{ contactName: "Jane Doe", phoneE164: "+14785550101", textingEnabled: true }];

function renderForm() {
  return render(
    <ContactPhonesForm organizationId="org-1" defaultContactName="Jane Doe" initialPhones={saved} />,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ContactPhonesForm", () => {
  it("saves each number's texting switch", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ contactPhones: [{ ...saved[0], textingEnabled: false }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderForm();

    const texting = screen.getByRole("checkbox", { name: "Texting on" });
    expect(texting).toBeChecked();
    await user.click(texting);
    await user.click(screen.getByRole("button", { name: "Save mobile numbers" }));

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      contactPhones: [{ contactName: "Jane Doe", phone: "(478) 555-0101", textingEnabled: false }],
    });
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Texting on" })).not.toBeChecked());
  });

  it("locks the fields while a save is pending, so the response can't discard edits", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (finish = resolve))));
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Save mobile numbers" }));

    expect(screen.getByLabelText("Contact name")).toBeDisabled();
    expect(screen.getByLabelText("Mobile number")).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Texting on" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Remove number 1/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "+ Add mobile number" })).toBeDisabled();

    finish(Response.json({ contactPhones: saved }));
    await waitFor(() => expect(screen.getByLabelText("Mobile number")).toBeEnabled());
  });

  it("marks the field a validation error is about and ties the message to it", async () => {
    const message = "\"555\" for Jane Doe is not a valid mobile number.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: message, errors: [message], fieldErrors: [{ index: 0, field: "phone", message }] },
          { status: 400 },
        ),
      ),
    );
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Save mobile numbers" }));

    const phone = await screen.findByLabelText("Mobile number");
    await waitFor(() => expect(phone).toHaveAttribute("aria-invalid", "true"));
    expect(phone).toHaveAccessibleDescription(message);
    expect(screen.getByLabelText("Contact name")).not.toHaveAttribute("aria-invalid", "true");
  });
});
