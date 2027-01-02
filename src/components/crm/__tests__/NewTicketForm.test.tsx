// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import NewTicketForm from "../NewTicketForm";

const fetchMock = vi.fn();
const slots = () =>
  Response.json({
    uploads: [
      { uploadUrl: "https://storage.test/0?token=t", contentType: "image/heic", claim: "claim-0" },
      { uploadUrl: "https://storage.test/1?token=t", contentType: "application/octet-stream", claim: "claim-1" },
    ],
  });
const files = [new File(["heic"], "IMG_1.HEIC", { type: "image/heic" }), new File(["?"], "mystery")];

beforeEach(() => {
  router.push.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fill(selected: File[]) {
  const { container } = render(<NewTicketForm />);
  const title = screen.getByLabelText("What do you need?") as HTMLInputElement;
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(title, { target: { value: "Broken form" } });
  fireEvent.change(screen.getByLabelText("Details"), { target: { value: "See photo" } });
  Object.defineProperty(input, "files", { configurable: true, value: selected });
  return { title, input, submit: () => fireEvent.click(screen.getByRole("button", { name: "Create ticket" })) };
}

describe("NewTicketForm attachments", () => {
  it("uploads files straight to storage and submits only their claims", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/crm/tickets/uploads") return slots();
      if (url === "/api/crm/tickets") return Response.json({ ticketId: "t1" }, { status: 201 });
      return Response.json({});
    });
    const { input, submit } = fill([...files, new File([], "empty.txt")]);
    expect(input.accept).toBe("");
    submit();

    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/portal/tickets/t1"));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      ticketId: null,
      files: [
        { name: "IMG_1.HEIC", size: 4, type: "image/heic" },
        { name: "mystery", size: 1, type: "" },
      ],
    });
    const put = fetchMock.mock.calls.find(([url]) => url === "https://storage.test/1?token=t")![1];
    expect(put).toMatchObject({ method: "PUT", credentials: "omit" });
    expect(put.headers["content-type"]).toBe("application/octet-stream");
    const form = fetchMock.mock.calls.at(-1)![1].body as FormData;
    expect(form.has("attachments")).toBe(false);
    expect(form.getAll("stagedAttachments")).toEqual(["claim-0", "claim-1"]);
  });

  it("keeps the draft and creates nothing when an upload fails", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === "/api/crm/tickets/uploads" ? slots() : new Response("", { status: 500 }),
    );
    const { title, submit } = fill(files);
    submit();
    expect(await screen.findByText(/Couldn't upload IMG_1\.HEIC/)).toBeInTheDocument();
    expect(title.value).toBe("Broken form");
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/crm/tickets")).toBe(false);
    expect(screen.getByRole("button", { name: "Create ticket" })).toBeEnabled();
  });

  it("creates a Ticket without files in one request", async () => {
    fetchMock.mockResolvedValue(Response.json({ ticketId: "t1" }, { status: 201 }));
    fill([]).submit();
    await waitFor(() => expect(router.push).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
