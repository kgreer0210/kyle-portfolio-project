// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SmsOptInForm from "../SmsOptInForm";
import { SMS_CONSENT_VERSION } from "@/data/smsConsent";

const fetchMock = vi.fn();

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

function fill(name: string, phone: string) {
  fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: name } });
  fireEvent.change(screen.getByLabelText(/^Mobile number/), { target: { value: phone } });
}

function sentBody() {
  return JSON.parse(fetchMock.mock.calls[0][1].body as string);
}

describe("SmsOptInForm", () => {
  it("submits with the consent box left unchecked", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ status: "unchecked" }) });
    render(<SmsOptInForm />);

    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.required).toBe(false);

    fill("Pat Client", "(478) 555-0123");
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    expect(
      await screen.findByText("Thanks, I got your info. You haven't opted in to text messages."),
    ).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/api/sms-consent", expect.anything());
    expect(sentBody()).toMatchObject({
      name: "Pat Client",
      phone: "(478) 555-0123",
      consent: false,
      consentVersion: SMS_CONSENT_VERSION,
    });
    // The server owns the stored page URL; the form doesn't send one.
    expect(sentBody()).not.toHaveProperty("pageUrl");
  });

  it("sends consent true when the box is checked and shows the one checked message", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ status: "checked" }) });
    render(<SmsOptInForm />);

    fill("Pat Client", "4785550123");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    expect(
      await screen.findByText(
        "Thanks, I got your info. If you ever texted STOP to (478) 777-5799, text START to that number to turn texts back on.",
      ),
    ).toBeTruthy();
    expect(sentBody().consent).toBe(true);
  });

  it("asks for a reload when the server says the consent wording is stale", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => ({
        error: "This page has changed since you opened it. Please reload it and submit again.",
        code: "stale",
      }),
    });
    render(<SmsOptInForm />);
    fill("Pat Client", "4785550123");
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This page has changed since you opened it. Please reload it and submit again.",
    );
  });

  it("blocks an invalid phone number before sending", async () => {
    vi.stubGlobal("fetch", fetchMock);
    render(<SmsOptInForm />);
    fill("Pat", "555-0123");
    fireEvent.submit(screen.getByRole("button", { name: "Submit" }).closest("form")!);
    await waitFor(() => expect(screen.getByText(/valid US mobile number/)).toBeTruthy());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
