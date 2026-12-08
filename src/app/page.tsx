import HomeClient from "./HomeClient";
import { Metadata } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import { loadGoogleReviews } from "../lib/googleReviews";

export const metadata: Metadata = {
  title: "KYGR Solutions | Custom Software for Growing Businesses",
  description: "Custom websites, apps, and automations from Georgia, built with care for wherever you are. I build the site, app, or automation you’ve been picturing, so you get your time back.",
  alternates: {
    canonical: "/",
  },
};

// Refresh the live Google reviews about once a day, in the background.
export const revalidate = 86400;

export default async function Home() {
  const { status, reviews, summary } = await loadGoogleReviews();

  // A failed background refresh throws so Next keeps serving the last good
  // page instead of swapping live reviews for the static list. The build
  // never throws: it renders the static list so a deploy can't fail on Google.
  if (
    status === "failed" &&
    process.env.NODE_ENV === "production" &&
    process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD
  ) {
    throw new Error("Google reviews refresh failed; keeping the last page");
  }

  return <HomeClient reviews={reviews} reviewSummary={summary} />;
}
