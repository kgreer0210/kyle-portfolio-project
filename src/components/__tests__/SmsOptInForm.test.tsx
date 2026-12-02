// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SmsOptInForm from "../SmsOptInForm";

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
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ consent: false }) });
    render(<SmsOptInForm />);

    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.required).toBe(false);

    fill("Pat Client", "(478) 555-0123");
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    expect(
      await screen.findByText("Thanks — we got your info. You have not opted in to text messages."),
    ).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/api/sms-consent", expect.anything());
    expect(sentBody()).toMatchObject({ name: "Pat Client", phone: "(478) 555-0123", consent: false });
  });

  it("sends consent true when the box is checked", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ consent: true }) });
    render(<SmsOptInForm />);

    fill("Pat Client", "4785550123");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    expect(
      await screen.findByText(
        "Thanks — you're set. Save [BUSINESS_NUMBER] in your contacts as KYGR Solutions.",
      ),
    ).toBeTruthy();
    expect(sentBody().consent).toBe(true);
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
