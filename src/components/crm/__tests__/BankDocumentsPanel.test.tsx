// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const uploadToSignedUrl = vi.fn<(...args: unknown[]) => Promise<{ error: null }>>(async () => ({ error: null }));
vi.mock("@/lib/supabase/browser", () => ({
  createBrowserSupabaseClient: () => ({ storage: { from: () => ({ uploadToSignedUrl }) } }),
}));

import type { AchAuthorizationView, BankDocumentView } from "@/lib/bankDocuments/service";
import BankDocumentsPanel from "../BankDocumentsPanel";
import IncompleteAuthorizations from "../IncompleteAuthorizations";

const check: BankDocumentView = {
  id: "doc-1",
  kind: "bank_document",
  fileName: "Acme – bank document – 2026-12-18.pdf",
  fileType: "pdf",
  fileSize: 2048,
  uploadedAt: "2026-12-18T15:00:00.000Z",
  deletedAt: null,
};

function authorization(overrides: Partial<AchAuthorizationView> = {}): AchAuthorizationView {
  return {
    id: "auth-1",
    startedAt: "2026-12-18T15:00:00.000Z",
    slots: { signed_form: null, bank_document: null },
    missing: ["signed_form", "bank_document"],
    deletedFiles: [],
    openLink: null,
    revocationDate: null,
    keepUntil: null,
    needsRetentionWarning: true,
    removable: true,
    ...overrides,
  };
}

function panel(authorizations: AchAuthorizationView[] | null) {
  return <BankDocumentsPanel organizationId="org-1" authorizations={authorizations} today="2026-12-20" />;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  uploadToSignedUrl.mockClear();
});

describe("Bank documents tab", () => {
  it("shows what each ACH authorization is missing", () => {
    render(
      panel([
        authorization({
          slots: { signed_form: null, bank_document: check },
          missing: ["signed_form"],
          removable: false,
        }),
      ]),
    );
    expect(screen.getByText("Missing: signed form")).toBeInTheDocument();
    const slot = screen.getByRole("region", { name: "Voided check or direct deposit form" });
    expect(within(slot).getByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      "/api/admin/bank-documents/doc-1/download",
    );
    expect(within(slot).queryByRole("button", { name: "Create upload link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("says it couldn't load instead of showing none", () => {
    render(panel(null));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load");
    expect(screen.queryByText("No ACH authorizations yet.")).toBeNull();
  });

  it("uploads the signed form to private storage without sending its file name", async () => {
    const fetchMock = vi.fn(async (path: string) =>
      Response.json(path.endsWith("/files") ? { uploadId: "up-1", path: "staging/x", uploadToken: "t" } : { ok: true }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(panel([authorization()]));

    const slot = screen.getByRole("region", { name: "Signed form" });
    const file = new File(["%PDF-1.7"], "acct 123456789.pdf", { type: "application/pdf" });
    await user.upload(within(slot).getByLabelText(/Upload it yourself/), file);
    await user.click(within(slot).getByRole("button", { name: "Upload" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      "/api/admin/ach-authorizations/auth-1/files",
      "/api/admin/bank-uploads/up-1/finish",
    ]);
    expect(uploadToSignedUrl).toHaveBeenCalledWith("staging/x", "t", expect.anything(), {
      contentType: "application/pdf",
    });
    const sent = JSON.stringify([fetchMock.mock.calls, uploadToSignedUrl.mock.calls]);
    expect(sent).toContain("signed_form");
    expect(sent).not.toContain("123456789");
  });

  it("still says Kyle's file wasn't kept after the client's fills the slot", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) =>
        path.endsWith("/files")
          ? Response.json({ uploadId: "up-1", path: "staging/x", uploadToken: "t" })
          : Response.json({ error: "Another file got there first, so this one wasn't kept." }, { status: 409 }),
      ),
    );
    const user = userEvent.setup();
    const { rerender } = render(panel([authorization()]));
    const slot = screen.getByRole("region", { name: "Voided check or direct deposit form" });
    await user.upload(
      within(slot).getByLabelText(/Upload it yourself/),
      new File(["%PDF-1.7"], "check.pdf", { type: "application/pdf" }),
    );
    await user.click(within(slot).getByRole("button", { name: "Upload" }));
    await within(slot).findByRole("alert");

    rerender(
      panel([
        authorization({
          slots: { signed_form: null, bank_document: check },
          missing: ["signed_form"],
          removable: false,
        }),
      ]),
    );
    expect(within(slot).getByRole("link", { name: "Download" })).toBeInTheDocument();
    expect(within(slot).getByRole("alert")).toHaveTextContent("this one wasn't kept");
  });

  it("stops showing a made link once another ACH authorization's link replaces it", async () => {
    let made = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ url: `https://kygr.test/bank-upload#${(made += 1)}`, expiresAt: "2026-12-27T15:00:00.000Z" }),
      ),
    );
    const user = userEvent.setup();
    render(panel([authorization(), authorization({ id: "auth-2" })]));
    const [first, second] = screen.getAllByTestId("ach-authorization");

    await user.click(within(first).getByRole("button", { name: "Create upload link" }));
    expect(await within(first).findByLabelText("Upload link")).toHaveValue("https://kygr.test/bank-upload#1");
    await user.click(within(second).getByRole("button", { name: "Create upload link" }));
    expect(await within(second).findByLabelText("Upload link")).toHaveValue("https://kygr.test/bank-upload#2");
    expect(within(first).queryByLabelText("Upload link")).toBeNull();
  });

  it("warns about Robins before deleting a file that must still be kept", async () => {
    const user = userEvent.setup();
    render(
      panel([
        authorization({
          slots: { signed_form: null, bank_document: check },
          missing: ["signed_form"],
          revocationDate: "2026-12-01",
          keepUntil: "2028-12-01",
          removable: false,
        }),
      ]),
    );
    await user.click(screen.getByRole("button", { name: "Delete file" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "Robins requires keeping this until Dec 1, 2028. Delete it anyway?",
    );
  });
});

describe("Overview's ACH authorizations list", () => {
  it("links each client to their Bank documents tab, and shows nothing when none are missing a file", () => {
    const { container, rerender } = render(
      <IncompleteAuthorizations
        authorizations={[
          { id: "auth-1", organizationId: "org-1", organizationName: "Acme", missing: ["signed_form"] },
        ]}
      />,
    );
    const link = screen.getByRole("link", { name: /Acme/ });
    expect(link).toHaveAttribute("href", "/admin/clients/org-1?tab=bank-documents");
    expect(link).toHaveTextContent("Signed form missing");

    rerender(<IncompleteAuthorizations authorizations={[]} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<IncompleteAuthorizations authorizations={null} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load");
  });
});
