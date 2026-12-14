/**
 * Copy for the Georgia website cost guide at /website-cost-georgia.
 *
 * Every dollar figure here is a third-party market range or an official
 * builder plan price, attributed to a source in `websiteCostSources`. None of
 * them is a KYGR price: KYGR quotes a one-time build price after the consult,
 * plus an optional monthly retainer, and publishes no amount for either.
 *
 * The FAQ strings are rendered on the page and in the FAQPage JSON-LD, so the
 * visible answers and the structured data always match.
 */

export const WEBSITE_COST_GA_PATH = "/website-cost-georgia";
export const WEBSITE_COST_GA_LABEL = "Website Cost in Georgia";

// The root layout title template appends " | KYGR Solutions".
export const websiteCostGaTitle = "How Much Does a Website Cost in Georgia?";
export const websiteCostGaDescription =
  "What a small business website costs in Georgia, including Macon and Warner Robins. Honest ranges, what changes the price, and when custom is worth it.";
export const websiteCostGaH1 =
  "How much does a website cost for a small business in Georgia?";

export const websiteCostGaIntro = [
  "I’m Kyle Greer. I design and build custom websites for small businesses here in Middle Georgia, including Macon, Warner Robins, Perry, and Byron, and I do the work myself.",
  "There isn’t one price for “a website,” because a five-page marketing site is a different project from a site with a client portal, appointment reminders, or IDX property search. Below are the ranges other firms publish, what actually changes the number, and how I quote a project once I understand the work. I don’t publish a one-size price, and if a simpler or cheaper option is enough, I’ll tell you.",
] as const;

export type WebsiteCostSourceId =
  | "wix"
  | "squarespace"
  | "georgiaGuide"
  | "columbusGuide";

/** Third-party pages the market ranges come from, checked 2026-11-30. */
export const websiteCostSources: Record<
  WebsiteCostSourceId,
  { title: string; publisher: string; url: string }
> = {
  wix: {
    title: "Plans & Pricing",
    publisher: "wix.com",
    url: "https://www.wix.com/plans",
  },
  squarespace: {
    title: "Pricing",
    publisher: "squarespace.com",
    url: "https://www.squarespace.com/pricing",
  },
  georgiaGuide: {
    title: "How Much Does It Cost to Build a Website in Georgia?",
    publisher: "georgiaseocompany.com",
    url: "https://www.georgiaseocompany.com/website-cost/",
  },
  columbusGuide: {
    title: "How Much Does a Website Cost in Columbus, GA? (2026 Guide)",
    publisher: "gawebsiteexperts.com",
    url: "https://www.gawebsiteexperts.com/website-cost-columbus-ga.html",
  },
};

export const WEBSITE_COST_SOURCES_CHECKED = "November 30, 2026";

/** Order the sources are numbered in on the page. */
export const websiteCostSourceOrder: readonly WebsiteCostSourceId[] = [
  "wix",
  "squarespace",
  "georgiaGuide",
  "columbusGuide",
];

export const websiteCostMarketRanges: ReadonlyArray<{
  option: string;
  cost: string;
  means: string;
  sources: readonly WebsiteCostSourceId[];
}> = [
  {
    option: "DIY builder (Wix, Squarespace, and similar)",
    cost: "About $17 to $29+ a month for a common paid plan, billed yearly, plus your time",
    means:
      "You build and maintain it. Hosting is included. A domain is often free for the first year, then renews.",
    sources: ["wix", "squarespace"],
  },
  {
    option: "Freelancer or one-person custom build",
    cost: "Roughly $500 to $5,000+ one time",
    means:
      "A marketing site built by one person. Monthly hosting or care is usually extra.",
    sources: ["georgiaGuide"],
  },
  {
    option: "Studio or small-agency custom build",
    cost: "Roughly $2,000 to $10,000+ one time",
    means:
      "A custom marketing site, sometimes with more pages or strategy work. Care plans are often about $50 to $150 a month, sometimes more.",
    sources: ["georgiaGuide", "columbusGuide"],
  },
  {
    option: "Low launch fee plus a monthly plan",
    cost: "A small up-front fee, then a monthly payment",
    means:
      "A packaged site of a few pages, with hosting, updates, and care bundled into the monthly plan. Common with Georgia monthly-website shops.",
    sources: [],
  },
  {
    option: "Sites with a store, portals, automations, or IDX",
    cost: "Usually quoted after a call; online stores are often listed from about $5,000 to $50,000+",
    means:
      "Portals, automations, and IDX search are different projects, not a line item on a five-page brochure.",
    sources: ["georgiaGuide"],
  },
];

export const websiteCostGaFaqs = [
  {
    question: "How much does a website cost for a small business in Georgia?",
    answer:
      "There isn’t one price, because a brochure site is a different project from a site with portals, automations, or IDX search. In 2026, Georgia firms that publish numbers typically describe DIY builders as a monthly subscription (often around $17 to $29 a month for a common paid plan), freelancer or one-person builds roughly in the $500 to $5,000+ range, and studio builds roughly in the $2,000 to $10,000+ range, plus hosting or a care plan after launch. I don’t publish a one-size price. I’m Kyle Greer, a one-person shop in Middle Georgia. Book a free 30-minute consult and I’ll walk through the work and give you a real quote, and I’ll tell you if a simpler option is enough.",
  },
  {
    question: "How much does a website cost in Macon or Warner Robins?",
    answer:
      "The way a project is priced does not change from town to town in Middle Georgia. A marketing site for a Macon or Warner Robins business is quoted the same way as one in Perry or Byron: it depends on the scope, and a site with portals, automations, or IDX search is a different project from a five-page brochure. I work with owners in all of those towns. Book a free 30-minute call and I’ll walk through what you need and what it would take.",
  },
  {
    question: "Is a Wix or cheap monthly website enough, or do I need a custom site?",
    answer:
      "Sometimes a DIY builder or a simple monthly package is enough, especially for a basic brochure or a one-page placeholder, and I will tell you if that is the case. A custom site is worth talking about when a template is fighting the way you work, or when you need something a builder does not do well, such as a client portal, appointment reminders, or IDX property search on your own domain. Official Wix paid plans start at $17 a month when billed yearly, and Squarespace’s Basic plan is $19 a month billed annually. A custom build is a one-time project, quoted after we talk, with an optional monthly retainer if you want me to manage the site.",
  },
  {
    question: "Why don’t you list your prices on this page?",
    answer:
      "Because the work is not one-size. A conversion-focused marketing site is a different project from a site with portals, automations, or IDX, and I would rather quote the work you actually need than publish a number that does not fit. Book a free 30-minute consult and I’ll give you a real quote.",
  },
  {
    question: "What does a typical small business marketing site include?",
    answer:
      "The sites I build for local businesses are conversion-focused: a clear offer, fast pages, a layout that works on a phone, easy editing, and an obvious way to call or inquire. If you also need a client portal, appointment reminders, or IDX search, that is additional work, and we will scope it together.",
  },
  {
    question: "What ongoing costs should I budget for?",
    answer:
      "Every website has running costs after launch: a domain, hosting, security, and updates. On a DIY builder, hosting is usually included in the monthly plan. I charge a one-time build price, and an optional monthly retainer if you want me to manage the site. That retainer covers hosting, maintenance, and the domain. Managing it for you is what I prefer, but it isn’t required. If you don’t already own a domain, I buy it for you through my Vercel account. I’ll go over the quote on the call.",
  },
  {
    question: "Do I own my domain and website?",
    answer:
      "Yes. There’s no lock-in. If you don’t already own a domain, I buy it for you through my Vercel account while I’m managing the site. If you want to leave and manage the site yourself, I hand over the domain and hosting.",
  },
  {
    question: "How long does a website project take?",
    answer:
      "It depends on the size of the site and how quickly decisions get made. I’ll give you a realistic timeline on the call once I understand the scope.",
  },
  {
    question: "Will I be able to update the site myself?",
    answer:
      "Yes. I build with clear structure and easy editing in mind, so you are not stuck waiting on me for ordinary copy or photo changes. I’ll talk with you about what you want to handle yourself.",
  },
  {
    question: "Can you also build apps, automations, or an IDX home search?",
    answer:
      "Yes. For a local cleaning company I built customer and staff portals and one-button appointment text reminders. For Georgia realtors I build custom IDX search as an approved vendor for Georgia MLS and Central Georgia MLS. My services page and IDX page have the details.",
  },
  {
    question: "Do you work with businesses outside Middle Georgia?",
    answer:
      "Yes. I work with owners in Warner Robins, Macon, Perry, and Byron, and I also take work farther away, down the street or across the country.",
  },
] as const;

export const websiteCostGaSteps = [
  {
    number: "01",
    title: "Free consult",
    body: "A 30-minute call about how your business runs, what the site has to do, and where it is stuck.",
  },
  {
    number: "02",
    title: "Plan the right fit",
    body: "The site, and only the extras you actually need. A budget range helps, but you don’t have to name a number up front.",
  },
  {
    number: "03",
    title: "A custom proposal",
    body: "After the call, I’ll provide a custom strategy and proposal with a one-time build price for the work we talked about.",
  },
  {
    number: "04",
    title: "Build, launch, and partner",
    body: "Clean work and regular check-ins, then we go live. After launch, I can manage the site on an optional monthly retainer, or you can run it yourself.",
  },
] as const;
