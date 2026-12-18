import type { Metadata } from "next";
import BankUploadForm from "@/components/BankUploadForm";
import { getPublicTurnstileSiteKey } from "@/lib/turnstile";

export const metadata: Metadata = {
  title: "Send a bank document",
  description: "Send KYGR Solutions your voided check or direct deposit form.",
  robots: { index: false, follow: false },
  // The link's secret is in the fragment, which is never sent anywhere;
  // this keeps the page's address out of any request it makes too.
  referrer: "no-referrer",
};

/**
 * A client's Upload link opens here: /bank-upload#<secret>. The secret is
 * read in the browser only (a fragment never reaches the server, its logs,
 * or Sentry) and sent in request bodies to /api/bank-upload/*.
 */
export default function BankUploadPage() {
  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top,rgba(0,148,198,0.22),transparent_35%),linear-gradient(180deg,#000022_0%,#040f16_50%,#040f16_100%)] px-4 py-12 text-text-primary sm:py-16">
      <div className="mx-auto w-full max-w-xl">
        <p className="text-sm font-semibold tracking-wide text-blue-ncs">KYGR Solutions</p>
        <BankUploadForm turnstileSiteKey={getPublicTurnstileSiteKey()} />
      </div>
    </main>
  );
}
