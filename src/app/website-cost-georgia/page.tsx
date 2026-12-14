import type { Metadata } from "next";
import WebsiteCostGeorgiaClient from "./WebsiteCostGeorgiaClient";
import { CANONICAL_SITE_URL } from "@/lib/siteUrl";
import {
  WEBSITE_COST_GA_PATH,
  websiteCostGaDescription,
  websiteCostGaFaqs,
  websiteCostGaH1,
  websiteCostGaTitle,
} from "@/data/websiteCostGeorgia";

// A page-level openGraph or twitter object replaces the root layout's whole
// object, so the share image and site fields are restated here.
const SHARE_IMAGE = {
  url: "/logo.png",
  // public/logo.png's real size.
  width: 1145,
  height: 488,
  alt: "KYGR Solutions Logo",
};

export const metadata: Metadata = {
  // The root layout title template appends " | KYGR Solutions".
  title: websiteCostGaTitle,
  description: websiteCostGaDescription,
  keywords: [
    "how much does a website cost for a small business in Georgia",
    "small business website cost Georgia",
    "website cost Macon",
    "website cost Warner Robins",
    "website cost Middle Georgia",
    "custom website vs Wix cost Georgia",
  ],
  alternates: {
    canonical: WEBSITE_COST_GA_PATH,
  },
  openGraph: {
    type: "website",
    locale: "en_US",
    siteName: "KYGR Solutions",
    url: WEBSITE_COST_GA_PATH,
    title: websiteCostGaTitle,
    description: websiteCostGaDescription,
    images: [SHARE_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: websiteCostGaTitle,
    description: websiteCostGaDescription,
    images: [SHARE_IMAGE.url],
    creator: "@kygrsolutions",
  },
};

export default function WebsiteCostGeorgiaPage() {
  const pageUrl = `${CANONICAL_SITE_URL}${WEBSITE_COST_GA_PATH}`;

  const webPage = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    url: pageUrl,
    name: websiteCostGaH1,
    description: websiteCostGaDescription,
    inLanguage: "en-US",
    isPartOf: { "@type": "WebSite", name: "KYGR Solutions", url: CANONICAL_SITE_URL },
    author: { "@type": "Person", name: "Kyle Greer" },
  };

  const faqPage = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    url: pageUrl,
    mainEntity: websiteCostGaFaqs.map((faq) => ({
      "@type": "Question",
      name: faq.question,
      acceptedAnswer: {
        "@type": "Answer",
        text: faq.answer,
      },
    })),
  };

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(webPage) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqPage) }}
      />
      <WebsiteCostGeorgiaClient />
    </>
  );
}
