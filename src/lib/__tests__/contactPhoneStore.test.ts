import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import {
  NUMBERS_CHANGED_MESSAGE,
  replaceContactPhones,
  TEXT_IN_FLIGHT_MESSAGE,
} from "@/lib/contactPhoneStore";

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

  it("saves again when another save changed the client's numbers meanwhile", async () => {
    const answers = [
      { data: null, error: { code: "40001", message: "numbers changed" } },
      { data: [{ welcome_phone: "+14785550101" }], error: null },
    ];
    const client = { rpc: async () => answers.shift() } as unknown as SupabaseClient;

    const result = await replaceContactPhones(client, "org-1", numbers);

    expect(result).toEqual({ ok: true, welcome: ["+14785550101"] });
    expect(answers).toEqual([]);
  });

  it("asks the admin to save again when the numbers keep changing", async () => {
    const result = await replaceContactPhones(clientFailingWith("40001"), "org-1", numbers);
    expect(result).toEqual({ ok: false, error: NUMBERS_CHANGED_MESSAGE, conflict: true });
  });

  it("keeps other database errors generic", async () => {
    const result = await replaceContactPhones(clientFailingWith("XX000"), "org-1", numbers);
    expect(result).toEqual({ ok: false, error: "Unable to save phone numbers.", conflict: false });
  });
});
