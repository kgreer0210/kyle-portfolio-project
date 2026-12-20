import { describe, expect, it } from "vitest";
import {
  bankDocumentFileName,
  clientFirstName,
  deletionNeedsRetentionWarning,
  hashUploadToken,
  isUploadTokenShape,
  keepUntil,
  newUploadToken,
  sniffBankFileType,
  uploadLinkExpiry,
  uploadLinkState,
} from "@/lib/bankDocuments/rules";

const now = new Date("2026-12-18T15:00:00.000Z");

describe("Upload link state", () => {
  const open = {
    expiresAt: "2026-12-25T15:00:00.000Z",
    usedAt: null,
    cancelledAt: null,
  };

  it("is open until it expires 7 days after it was made", () => {
    expect(uploadLinkExpiry(now)).toBe("2026-12-25T15:00:00.000Z");
    expect(uploadLinkState(open, now)).toBe("open");
    expect(uploadLinkState(open, new Date("2026-12-25T14:59:59.000Z"))).toBe("open");
    expect(uploadLinkState(open, new Date("2026-12-25T15:00:00.000Z"))).toBe("expired");
  });

  it("is used once a file arrived, even after it would have expired", () => {
    const used = { ...open, usedAt: "2026-12-19T10:00:00.000Z" };
    expect(uploadLinkState(used, now)).toBe("used");
    expect(uploadLinkState(used, new Date("2027-01-30T00:00:00.000Z"))).toBe("used");
  });

  it("is cancelled once Kyle cancels it", () => {
    expect(uploadLinkState({ ...open, cancelledAt: "2026-12-18T16:00:00.000Z" }, now)).toBe(
      "cancelled",
    );
  });
});

describe("Upload link secret", () => {
  it("is long, random and URL-safe, and only its hash is kept", () => {
    const a = newUploadToken();
    const b = newUploadToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isUploadTokenShape(a)).toBe(true);
    expect(hashUploadToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashUploadToken(a)).toBe(hashUploadToken(a));
    expect(hashUploadToken(a)).not.toBe(hashUploadToken(b));
  });

  it("rejects anything that is not a link secret before it reaches a query", () => {
    expect(isUploadTokenShape("")).toBe(false);
    expect(isUploadTokenShape("short")).toBe(false);
    expect(isUploadTokenShape(`${"a".repeat(42)}=`)).toBe(false);
    expect(isUploadTokenShape("a".repeat(44))).toBe(false);
    expect(isUploadTokenShape(42)).toBe(false);
  });
});

describe("Keeping a Bank document", () => {
  it("keeps it two years past its Revocation date", () => {
    expect(keepUntil("2026-03-10")).toBe("2028-03-10");
    // A leap day keeps it one day longer, never shorter.
    expect(keepUntil("2028-02-29")).toBe("2030-03-01");
  });

  it("has no keep-until date while active", () => {
    expect(keepUntil(null)).toBeNull();
  });

  it("warns before deleting an active document or one still inside its two years", () => {
    expect(deletionNeedsRetentionWarning({ revocationDate: null }, "2030-01-01")).toBe(true);
    expect(deletionNeedsRetentionWarning({ revocationDate: "2026-03-10" }, "2028-03-09")).toBe(true);
    expect(deletionNeedsRetentionWarning({ revocationDate: "2026-03-10" }, "2028-03-10")).toBe(false);
    expect(deletionNeedsRetentionWarning({ revocationDate: "2026-03-10" }, "2029-01-01")).toBe(false);
  });
});

describe("Bank document file type", () => {
  const bytes = (...values: number[]) => new Uint8Array([...values, 0, 0, 0, 0]);

  it("recognizes PDF, JPG and PNG from the file's first bytes", () => {
    expect(sniffBankFileType(new TextEncoder().encode("%PDF-1.7\n"))).toBe("pdf");
    expect(sniffBankFileType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("jpg");
    expect(sniffBankFileType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe("png");
  });

  it("rejects anything else, whatever its name or declared type said", () => {
    expect(sniffBankFileType(new TextEncoder().encode("<html><script>"))).toBeNull();
    expect(sniffBankFileType(bytes(0x47, 0x49, 0x46, 0x38))).toBeNull(); // GIF
    expect(sniffBankFileType(new Uint8Array([]))).toBeNull();
    expect(sniffBankFileType(new Uint8Array([0xff, 0xd8]))).toBeNull();
  });
});

describe("Bank document file name", () => {
  it("is named by the site, never by the client", () => {
    expect(
      bankDocumentFileName({ kind: "bank_document", organizationName: "Acme", uploadedOn: "2026-12-18", fileType: "pdf" }),
    ).toBe("Acme – bank document – 2026-12-18.pdf");
    expect(
      bankDocumentFileName({ kind: "bank_document", organizationName: "Peach State Roofing", uploadedOn: "2026-12-18", fileType: "jpg" }),
    ).toBe("Peach State Roofing – bank document – 2026-12-18.jpg");
  });

  it("tells a signed form from a Bank document", () => {
    expect(
      bankDocumentFileName({
        kind: "signed_form",
        organizationName: "Acme",
        uploadedOn: "2026-12-20",
        fileType: "pdf",
      }),
    ).toBe("Acme – signed ACH authorization – 2026-12-20.pdf");
  });

  it("drops characters a download name can't hold", () => {
    expect(
      bankDocumentFileName({ kind: "bank_document", organizationName: 'A/B: "C"\n<D>', uploadedOn: "2026-12-18", fileType: "png" }),
    ).toBe("A B C D – bank document – 2026-12-18.png");
    expect(
      bankDocumentFileName({ kind: "bank_document", organizationName: "///", uploadedOn: "2026-12-18", fileType: "png" }),
    ).toBe("Client – bank document – 2026-12-18.png");
  });
});

describe("Client's first name on the upload page", () => {
  it("greets the primary contact by first name", () => {
    expect(clientFirstName("Jane Doe")).toBe("Jane");
    expect(clientFirstName("  Jane  ")).toBe("Jane");
  });

  it("has none when the client has no primary contact", () => {
    expect(clientFirstName(null)).toBeNull();
    expect(clientFirstName("   ")).toBeNull();
  });
});

describe("Picking a file on the upload page", () => {
  it("declares PDF, JPG and PNG files, and works out a blank type from the extension", async () => {
    const { bankUploadMimeType } = await import("@/lib/bankDocuments/fileTypes");
    expect(bankUploadMimeType({ name: "check.jpg", type: "image/jpeg" })).toBe("image/jpeg");
    expect(bankUploadMimeType({ name: "form.PDF", type: "" })).toBe("application/pdf");
    expect(bankUploadMimeType({ name: "scan.jpeg", type: "" })).toBe("image/jpeg");
    expect(bankUploadMimeType({ name: "scan.png", type: "" })).toBe("image/png");
  });

  it("refuses anything else", async () => {
    const { bankUploadMimeType } = await import("@/lib/bankDocuments/fileTypes");
    expect(bankUploadMimeType({ name: "photo.heic", type: "image/heic" })).toBeNull();
    expect(bankUploadMimeType({ name: "check.pdf", type: "text/html" })).toBeNull();
    expect(bankUploadMimeType({ name: "notes", type: "" })).toBeNull();
  });
});
