import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import {
  LEGAL_CONTACT_EMAIL,
  LEGAL_EFFECTIVE_DATE,
  LEGAL_ENTITY_NAME,
  LEGAL_MAILING_ADDRESS,
  SMS_BUSINESS_NUMBER,
  SMS_BUSINESS_NUMBER_HREF,
} from "@/data/contact";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description:
    "How KYGR Solutions LLC collects, uses, and protects information from its website, contact form, and customer care text messages.",
  alternates: {
    canonical: "/privacy",
  },
};

export default function PrivacyPage() {
  return (
    <LegalPage
      title={`Privacy Policy — ${LEGAL_ENTITY_NAME}`}
      effectiveDate={LEGAL_EFFECTIVE_DATE}
    >
      <p>
        KYGR Solutions LLC (&quot;KYGR Solutions,&quot; &quot;we,&quot;
        &quot;us&quot;) provides website, app, and automation services. This
        policy explains what information we collect and how we use it.
      </p>
      <p>
        <strong>Information we collect.</strong> Information you provide
        through our contact form, scheduling tools, email, phone, or text
        messages, such as your name, email address, phone number, business
        details, and project requests. Our site uses Google Analytics to
        understand traffic in aggregate, Sentry to diagnose errors, and
        Cloudflare Turnstile to block spam on our forms. These services may
        collect device and usage information such as IP address and browser
        type.
      </p>
      <p>
        <strong>How we use it.</strong> To respond to inquiries, deliver and
        support client projects, send service-related communications, and run
        our business.
      </p>
      <p>
        <strong>Text messaging (SMS).</strong> If you opt in to text messages
        from KYGR Solutions, we collect your mobile number and a record of your
        consent. We use them only to provide customer care for your projects.
        Mobile phone numbers and SMS opt-in data and consent will not be shared
        with, or sold to, any third parties or affiliates for marketing or
        promotional purposes. We use a messaging provider (Twilio) only to send
        and receive our messages. This information is not shared with third
        parties except as needed to deliver the messaging service or as
        required by law.
      </p>
      <p>
        <strong>Sharing.</strong> We do not sell personal information. We share
        it only with service providers who help us operate our business (for
        example, hosting, email, and messaging providers), or when required by
        law.
      </p>
      <p>
        <strong>Security and retention.</strong> We use reasonable safeguards
        and keep information only as long as needed for the purposes above or
        as required by law.
      </p>
      <p>
        <strong>Your choices.</strong> You can reply STOP to any text to opt out
        of messages, or email us to ask about, correct, or delete your
        information.
      </p>
      <p>
        <strong>Contact.</strong> {LEGAL_ENTITY_NAME}, {LEGAL_MAILING_ADDRESS}{" "}
        · <a href={`mailto:${LEGAL_CONTACT_EMAIL}`}>{LEGAL_CONTACT_EMAIL}</a> ·
        Text <a href={SMS_BUSINESS_NUMBER_HREF}>{SMS_BUSINESS_NUMBER}</a>
      </p>
    </LegalPage>
  );
}
