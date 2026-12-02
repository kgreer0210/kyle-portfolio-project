import type { Metadata } from "next";
import LegalPage from "@/components/LegalPage";
import SmsOptInForm, { type SmsFormStatus } from "@/components/SmsOptInForm";
import { firstParam } from "@/lib/searchParams";

export const metadata: Metadata = {
  title: "Text Updates",
  description:
    "Existing KYGR Solutions clients can sign up to text the KYGR Solutions LLC support line about website and app requests.",
  alternates: {
    canonical: "/sms",
  },
};

const FORM_STATUSES: SmsFormStatus[] = [
  "opted-in",
  "not-opted-in",
  "invalid",
  "rate-limited",
  "error",
];

interface SmsPageProps {
  searchParams?: Promise<{ status?: string | string[] }>;
}

export default async function SmsPage({ searchParams }: SmsPageProps) {
  // Set only after a form post without JavaScript (see /api/sms-consent).
  const status = firstParam(((await searchParams) ?? {}).status);
  const initialStatus = FORM_STATUSES.find((value) => value === status);

  return (
    <LegalPage title="Get project updates by text">
      <p>
        Existing KYGR Solutions clients can text our support line for website
        and app requests.
      </p>
      <SmsOptInForm initialStatus={initialStatus} />
    </LegalPage>
  );
}
