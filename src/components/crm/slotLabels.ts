import type { BankFileKind } from "@/lib/bankDocuments/fileTypes";

/** What each slot of an ACH authorization is called in the admin. */
export const slotLabels: Record<BankFileKind, string> = {
  signed_form: "Signed form",
  bank_document: "Voided check or direct deposit form",
};
