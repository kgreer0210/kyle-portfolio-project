import { describe, expect, it } from "vitest";
import { normalizePhoneNumber, validateContactPhones } from "@/lib/contactPhones";

describe("normalizePhoneNumber", () => {
  it.each([
    ["(478) 555-0142", "+14785550142"],
    ["478-555-0142", "+14785550142"],
    ["478.555.0142", "+14785550142"],
    ["4785550142", "+14785550142"],
    ["1 478 555 0142", "+14785550142"],
    ["+1 (478) 555-0142", "+14785550142"],
    ["  +14785550142  ", "+14785550142"],
    ["+44 20 7946 0958", "+442079460958"],
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizePhoneNumber(input)).toBe(expected);
  });

  it.each([
    [""],
    ["555-0142"],
    ["478555014"],
    ["24785550142"],
    ["(078) 555-0142"],
    ["(411) 555-0142"],
    ["478-911-0142"],
    ["478-555-0142 ext 4"],
    ["call me"],
    ["+0 478 555 0142"],
    ["+1234567890123456"],
  ])("rejects %s", (input) => {
    expect(normalizePhoneNumber(input)).toBeNull();
  });
});

describe("validateContactPhones", () => {
  const organizationId = "org-acme";

  it("returns normalized numbers when every entry is valid and free", () => {
    const result = validateContactPhones({
      organizationId,
      entries: [
        { contactName: " Dana Reed ", phone: "(478) 555-0142" },
        { contactName: "Sam Ortiz", phone: "+1 478 555 0199" },
      ],
      takenNumbers: [{ phoneE164: "+14785550142", organizationId }],
    });

    expect(result).toEqual({
      ok: true,
      numbers: [
        { contactName: "Dana Reed", phoneE164: "+14785550142", textingEnabled: true },
        { contactName: "Sam Ortiz", phoneE164: "+14785550199", textingEnabled: true },
      ],
    });
  });

  it("keeps a number's texting switch, on unless turned off", () => {
    const result = validateContactPhones({
      organizationId,
      entries: [{ contactName: "Dana Reed", phone: "(478) 555-0142", textingEnabled: false }],
      takenNumbers: [],
    });

    expect(result).toEqual({
      ok: true,
      numbers: [{ contactName: "Dana Reed", phoneE164: "+14785550142", textingEnabled: false }],
    });
  });

  it("allows an empty list so every number can be removed", () => {
    expect(
      validateContactPhones({ organizationId, entries: [], takenNumbers: [] }),
    ).toEqual({ ok: true, numbers: [] });
  });

  it("rejects an invalid number with the text that was typed", () => {
    const result = validateContactPhones({
      organizationId,
      entries: [{ contactName: "Dana Reed", phone: "555-0142" }],
      takenNumbers: [],
    });

    expect(result).toEqual({
      ok: false,
      errors: ["\"555-0142\" for Dana Reed is not a valid mobile number."],
      fieldErrors: [
        { index: 0, field: "phone", message: "\"555-0142\" for Dana Reed is not a valid mobile number." },
      ],
    });
  });

  it("requires a contact name for each number", () => {
    const result = validateContactPhones({
      organizationId,
      entries: [{ contactName: "  ", phone: "478-555-0142" }],
      takenNumbers: [],
    });

    expect(result).toEqual({
      ok: false,
      errors: ["Add a contact name for (478) 555-0142."],
      fieldErrors: [
        { index: 0, field: "contactName", message: "Add a contact name for (478) 555-0142." },
      ],
    });
  });

  it("detects the same number entered twice in different formats", () => {
    const result = validateContactPhones({
      organizationId,
      entries: [
        { contactName: "Dana Reed", phone: "478-555-0142" },
        { contactName: "Sam Ortiz", phone: "+14785550142" },
      ],
      takenNumbers: [],
    });

    expect(result).toEqual({
      ok: false,
      errors: ["(478) 555-0142 is listed more than once."],
      fieldErrors: [{ index: 1, field: "phone", message: "(478) 555-0142 is listed more than once." }],
    });
  });

  it("rejects a number already saved to another client", () => {
    const result = validateContactPhones({
      organizationId,
      entries: [{ contactName: "Dana Reed", phone: "478.555.0142" }],
      takenNumbers: [{ phoneE164: "+14785550142", organizationId: "org-other" }],
    });

    expect(result).toEqual({
      ok: false,
      errors: [
        "(478) 555-0142 already belongs to another client. A number can match only one contact.",
      ],
      fieldErrors: [
        {
          index: 0,
          field: "phone",
          message:
            "(478) 555-0142 already belongs to another client. A number can match only one contact.",
        },
      ],
    });
  });
});
