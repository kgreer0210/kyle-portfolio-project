import type { Metadata } from "next";
import Link from "next/link";
import LegalPage from "@/components/LegalPage";
import {
  LEGAL_CONTACT_EMAIL,
  LEGAL_EFFECTIVE_DATE,
  LEGAL_ENTITY_NAME,
  SMS_BUSINESS_NUMBER,
  SMS_BUSINESS_NUMBER_HREF,
} from "@/data/contact";

export const metadata: Metadata = {
  title: "Terms of Service",
  description:
    "Terms of Service for kygrsolutions.com and KYGR Solutions LLC communications, including the KYGR Solutions Client Support SMS program terms.",
  alternates: {
    canonical: "/terms",
  },
};

export default function TermsPage() {
  return (
    <LegalPage
      title={`Terms of Service — ${LEGAL_ENTITY_NAME}`}
      effectiveDate={LEGAL_EFFECTIVE_DATE}
    >
      <p>
        These terms govern your use of kygrsolutions.com and of KYGR Solutions
        LLC&apos;s communications. Project work is governed by your separate
        client agreement. These terms are governed by the laws of the State of
        Georgia.
      </p>

      <h2
        id="sms-terms"
        className="scroll-mt-28 pt-2 text-2xl font-bold text-text-headings"
      >
        SMS Program Terms
      </h2>
      <ul className="list-disc space-y-3 pl-5">
        <li>
          <strong>Program:</strong> KYGR Solutions Client Support texts, sent
          by {LEGAL_ENTITY_NAME} from{" "}
          <a href={SMS_BUSINESS_NUMBER_HREF}>{SMS_BUSINESS_NUMBER}</a>.
        </li>
        <li>
          <strong>Who it&apos;s for:</strong> Existing KYGR Solutions clients
          who opt in.
        </li>
        <li>
          <strong>What you&apos;ll receive:</strong> Customer care text
          messages from Kyle at {LEGAL_ENTITY_NAME} about your support
          requests and project updates, such as request acknowledgements,
          replies, completion notices, and updates on your project. No
          marketing or promotional messages.
        </li>
        <li>
          <strong>Frequency:</strong> Message frequency varies.
        </li>
        <li>
          <strong>Cost:</strong> Msg &amp; data rates may apply.
        </li>
        <li>
          <strong>Opt out:</strong> Reply <strong>STOP</strong> at any time to
          stop all messages. Reply <strong>START</strong> to resume.
        </li>
        <li>
          <strong>Help:</strong> Reply <strong>HELP</strong> to{" "}
          {SMS_BUSINESS_NUMBER} or email{" "}
          <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a>.
        </li>
        <li>
          <strong>Carriers:</strong> Carriers are not liable for delayed or
          undelivered messages.
        </li>
        <li>
          <strong>Privacy:</strong> See our{" "}
          <Link href="/privacy">Privacy Policy</Link>.
        </li>
      </ul>
    </LegalPage>
  );
}
