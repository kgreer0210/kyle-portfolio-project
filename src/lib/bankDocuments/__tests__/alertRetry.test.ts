import { afterEach, describe, expect, it, vi } from "vitest";
import { createBankDocumentService } from "@/lib/bankDocuments/service";
import { createTestBankDocuments, pdfBytes } from "@/lib/bankDocuments/testing";
import { createTestDesk, testSiteUrl } from "@/lib/ticketDesk/testing";

/** The Bank document service wired to the real desk, as production wires them. */
async function setup() {
  for (const level of ["error", "warn", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  const bank = createTestBankDocuments();
  const world = createTestDesk();
  world.sms.disabled = true;
  world.relayFallback.channels = ["email"];
  bank.store.addOrganization({ id: "org-1", name: "Acme", primaryContactName: "Jane Doe" });
  const service = createBankDocumentService({
    store: bank.store,
    files: bank.files,
    clock: bank.clock,
    siteUrl: bank.siteUrl,
    alerts: { bankDocumentReceived: (input) => world.desk.alertBankDocumentReceived(input) },
  });
  const started = await service.startAuthorization({ organizationId: "org-1", adminId: "admin-1" });
  if (!started) throw new Error("expected an ACH authorization");
  const made = await service.createUploadLink({ authorizationId: started.authorizationId, adminId: "admin-1" });
  if (!made.ok) throw new Error("expected a link");
  const token = new URL(made.url).hash.slice(1);
  const slot = await service.startUpload(token, { mimeType: "application/pdf", size: 100 });
  if (slot.status !== "ready") throw new Error("expected a slot");
  bank.files.put(slot.path, pdfBytes(100));
  const alertedAt = () => bank.store.documents[0].alertedAt;
  return { bank, world, service, token, alertedAt };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Bank document alert while texting is disabled", () => {
  it("is emailed with only the client and the admin link", async () => {
    const { world, service, token, alertedAt } = await setup();
    await service.finishUpload(token);
    expect(world.relayFallback.sent).toMatchObject([
      { text: "[Acme] Bank document received", url: `${testSiteUrl}/admin/clients/org-1?tab=bank-documents` },
    ]);
    expect(JSON.stringify(world.relayFallback.sent)).not.toContain(token);
    expect(alertedAt()).not.toBeNull();
  });

  it("stays unrecorded until the desk's retry delivers it", async () => {
    const { world, service, token, alertedAt } = await setup();
    world.relayFallback.failing = ["email"];
    await service.finishUpload(token);
    expect(alertedAt()).toBeNull();

    world.relayFallback.failing = [];
    await world.desk.retryFailedRelayAlerts();
    await service.sweepUnfinishedUploads();
    await service.finishUpload(token);
    expect(alertedAt()).not.toBeNull();
    expect(world.relayFallback.sent).toHaveLength(1);
  });

  it("is no longer asked about by the sweep after 8 days", async () => {
    const { bank, world, service, token } = await setup();
    world.relayFallback.failing = ["email"];
    await service.finishUpload(token);
    world.store.relayDeliveries.length = 0;
    world.relayFallback.failing = [];
    bank.clock.advanceDays(9);
    await service.sweepUnfinishedUploads();
    expect(world.relayFallback.sent).toEqual([]);
  });
});
