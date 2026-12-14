import { WEBSITE_COST_GA_PATH } from "./websiteCostGeorgia";

export const WEBSITE_DESIGN_MG_PATH = "/website-design-middle-georgia";
export const WEBSITE_DESIGN_MG_LABEL = "Website Design in Middle Georgia";

export const websiteDesignMgTitle = "Web Designer in Warner Robins & Macon, GA";
export const websiteDesignMgDescription =
  "Custom websites for Warner Robins, Macon, Perry, and Byron businesses. I’m a one-person shop, and I don’t stop until the site works the way you expect.";
export const websiteDesignMgH1 =
  "Website design for Warner Robins, Macon, Perry, and Byron";

export const websiteDesignMgIntro = [
  "I’m Kyle Greer. I design and build conversion-focused websites for small businesses here in Middle Georgia, and I do the work myself. If you’ve been picturing a better site, I’ll help you turn it into something that is fast, clear, and easy to contact — and I don’t stop until it works the way you expect.",
  "I work with owners in Warner Robins, Macon, Perry, and Byron, and I also take work farther away — down the street or across the country.",
] as const;

export const websiteDesignMgFaqs = [
  {
    question: "Do you build websites for businesses in Warner Robins and Macon?",
    answer:
      "Yes. I design and build custom websites for small businesses in Warner Robins, Macon, Perry, Byron, and the rest of Middle Georgia. I also work with clients farther away.",
  },
  {
    question: "Do you design websites for businesses in Macon and Bibb County?",
    answer:
      "Yes. I design and build websites for small businesses in Macon and Bibb County, including contractors, handymen, and other trades. I’m based in Byron, and you work with me directly from the first call through launch.",
  },
  {
    question: "Are you a local web designer or a remote agency?",
    answer:
      "I’m Kyle Greer, a one-person shop in Middle Georgia. You work with me directly, from the first call through launch.",
  },
  {
    question: "What kind of websites do you build?",
    answer:
      "Conversion-focused sites meant to bring in leads: a clear offer, fast pages, a design that works on a phone, and an easy way to contact you. When a business also needs a client portal, appointment reminders, or IDX property search, I build that too.",
  },
  {
    question: "What is the difference between a template site and a custom website?",
    answer:
      "A template or DIY builder can be enough for a simple brochure. A custom site is built around how your business actually works, so the pages, offers, and — if you need them — portals or automations fit you, instead of forcing you into someone else’s layout.",
  },
  {
    question:
      "How much does a website cost for a small business in Middle Georgia?",
    answer:
      "It depends on the scope: a marketing site is a different project from a site with portals, automations, or IDX search. I don’t publish a one-size price. Book a free 30-minute call and I’ll walk through what you need and what it would take.",
    moreLink: {
      before: "For the fuller ranges-and-tradeoffs answer, read my guide to ",
      label: "how much a website costs in Georgia",
      after: ".",
      href: WEBSITE_COST_GA_PATH,
    },
  },
  {
    question: "Can you also build apps, automations, or an IDX home search?",
    answer:
      "Yes. For a local cleaning company I built customer and staff portals and one-button appointment text reminders. For a Middle Georgia realtor I built custom IDX search using Georgia MLS and Central Georgia MLS. I’m an approved IDX vendor with access to both. Tell me what you’re trying to take off your plate.",
  },
  {
    question: "Will I be able to update the site myself?",
    answer:
      "Yes. I build with clear structure and easy editing in mind, so you are not stuck waiting on me for ordinary copy or photo changes. I’ll talk with you about what you want to handle yourself.",
  },
  {
    question: "How long does a website project take?",
    answer:
      "It depends on the size of the site and how quickly decisions get made. I’ll give you a realistic timeline on the call once I understand the scope.",
  },
] as const;

export type WebsiteDesignMgFaq = (typeof websiteDesignMgFaqs)[number];

/**
 * The full answer as plain text, including any follow-on link sentence, so
 * the FAQPage JSON-LD matches what the page shows.
 */
export function websiteDesignMgFaqText(faq: WebsiteDesignMgFaq): string {
  if (!("moreLink" in faq)) return faq.answer;
  const { before, label, after } = faq.moreLink;
  return `${faq.answer} ${before}${label}${after}`;
}

export const websiteDesignMgSteps = [
  {
    number: "01",
    title: "Free consult",
    body: "A 30-minute call about how your business runs and where it is stuck.",
  },
  {
    number: "02",
    title: "Plan the right fit",
    body: "The site, and only the extras you actually need.",
  },
  {
    number: "03",
    title: "Build with care",
    body: "Clean work, regular check-ins, and attention to details other people would miss.",
  },
  {
    number: "04",
    title: "Launch and partner",
    body: "Go live, then keep improving.",
  },
] as const;

export const websiteDesignMgAreaServed = [
  "Warner Robins",
  "Macon",
  "Perry",
  "Byron",
] as const;
