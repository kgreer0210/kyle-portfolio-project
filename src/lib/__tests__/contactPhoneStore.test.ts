import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { replaceContactPhones, TEXT_IN_FLIGHT_MESSAGE } from "@/lib/contactPhoneStore";

function clientFailingWith(code: string) {
  return {
    rpc: async () => ({ data: null, error: { code, message: "raised for +14785550101" } }),
  } as unknown as SupabaseClient;
}

const numbers = [{ contactName: "Jane", phoneE164: "+14785550101", textingEnabled: false }];

describe("replaceContactPhones", () => {
  it("answers a save that races a text being sent as a conflict to retry", async () => {
    const result = await replaceContactPhones(clientFailingWith("55006"), "org-1", numbers);
    expect(result).toEqual({ ok: false, error: TEXT_IN_FLIGHT_MESSAGE, conflict: true });
  });

  it("keeps other database errors generic", async () => {
    const result = await replaceContactPhones(clientFailingWith("XX000"), "org-1", numbers);
    expect(result).toEqual({ ok: false, error: "Unable to save phone numbers.", conflict: false });
  });
});
