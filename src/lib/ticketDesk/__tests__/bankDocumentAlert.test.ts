import { describe, expect, it } from "vitest";
import { createTestDesk, testKylePhone, testSiteUrl } from "@/lib/ticketDesk/testing";

function alertsToKyle(sms: { sent: Array<{ to: string; body: string }> }) {
  return sms.sent.filter((message) => message.to === testKylePhone).map((message) => message.body);
}

describe("ticket desk: Relay alert for a Bank document", () => {
  it("tells Kyle's phone a Bank document arrived, links to the client's Bank documents tab, and logs it", async () => {
    const { desk, store, sms, clock } = createTestDesk();

    const outcome = await desk.alertBankDocumentReceived({
      bankDocumentId: "doc-1",
      organizationId: "org-1",
      organizationName: "Acme",
    });

    const body = `[Acme] Bank document received\n${testSiteUrl}/admin/clients/org-1?tab=bank-documents`;
    expect(outcome).toBe("sent");
    expect(alertsToKyle(sms)).toEqual([body]);
    expect(store.relayAlerts).toEqual([
      {
        ticketId: null,
        bankDocumentId: "doc-1",
        messageId: null,
        body,
        sentAt: clock.now().toISOString(),
        providerMessageId: "SM1",
      },
    ]);
  });

  it("texts and logs nothing, and stays undelivered, when Kyle's phone opted out and no fallback is set", async () => {
    const { desk, store, sms, clock } = createTestDesk();
    await store.recordTextKeywordConsent({
      phoneE164: testKylePhone,
      consent: false,
      keyword: "STOP",
      occurredAt: clock.now().toISOString(),
    });

    const outcome = await desk.alertBankDocumentReceived({
      bankDocumentId: "doc-1",
      organizationId: "org-1",
      organizationName: "Acme",
    });

    expect(outcome).toBe("failed");
    expect(alertsToKyle(sms)).toEqual([]);
    expect(store.relayAlerts).toEqual([]);
  });

  it("texts nothing, and stays undelivered, without Kyle's phone or a fallback", async () => {
    const { desk, sms } = createTestDesk({ kylePersonalPhone: null });

    expect(
      await desk.alertBankDocumentReceived({
        bankDocumentId: "doc-1",
        organizationId: "org-1",
        organizationName: "Acme",
      }),
    ).toBe("failed");
    expect(sms.sent).toEqual([]);
  });
});
