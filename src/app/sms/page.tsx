import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import SmsOptInForm from "@/components/SmsOptInForm";
import {
  LEGAL_ENTITY_NAME,
  SMS_BUSINESS_NUMBER,
  SMS_BUSINESS_NUMBER_HREF,
} from "@/data/contact";
import { headers } from "next/headers";
import {
  parseSmsFormNotice,
  SMS_FORM_NOTICE_HEADER,
} from "@/lib/smsFormNotice";

export const metadata: Metadata = {
  title: "Text Updates",
  description:
    "Existing KYGR Solutions clients can sign up to text the KYGR Solutions LLC support line about website and app requests.",
  alternates: {
    canonical: "/sms",
  },
};

export default async function SmsPage() {
  // Set only on the first load after a form post without JavaScript: the
  // route leaves a one-time cookie that middleware.ts turns into this header
  // and clears (src/lib/smsFormNotice.ts). The URL never carries it.
  const initialNotice = parseSmsFormNotice(
    (await headers()).get(SMS_FORM_NOTICE_HEADER),
  );

  return (
    <LegalPage title="Get project updates by text">
      <p>
        Existing KYGR Solutions clients can text the {LEGAL_ENTITY_NAME}{" "}
        support line at{" "}
        <a href={SMS_BUSINESS_NUMBER_HREF}>{SMS_BUSINESS_NUMBER}</a> for
        website and app requests. Sign up below; checking the box is optional.
      </p>
      <SmsOptInForm initialNotice={initialNotice} />
    </LegalPage>
  );
}
