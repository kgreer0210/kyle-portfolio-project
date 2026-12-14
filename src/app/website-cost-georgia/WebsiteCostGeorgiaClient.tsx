"use client";

import { motion } from "motion/react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Breadcrumb } from "../../components";
import { useReveal } from "../../lib/motionPresets";
import { IDX_PATH } from "../../data/idx";
import {
  BUSINESS_EMAIL,
  CONSULT_CALL_URL,
  EMAIL_HREF,
  PHONE_DISPLAY,
  PHONE_HREF,
} from "../../data/contact";
import { WEBSITE_DESIGN_MG_PATH } from "../../data/websiteDesignMiddleGeorgia";
import {
  WEBSITE_COST_SOURCES_CHECKED,
  websiteCostGaFaqs,
  websiteCostGaH1,
  websiteCostGaIntro,
  websiteCostGaSteps,
  websiteCostMarketRanges,
  websiteCostSourceOrder,
  websiteCostSources,
} from "../../data/websiteCostGeorgia";
import {
  trackBookCallClick,
  trackEmailClick,
  trackMessageClick,
  trackPhoneClick,
} from "@/lib/analytics";

const trackPhone = () => trackPhoneClick("cost_guide");
const trackMessage = () => trackMessageClick("cost_guide");
const trackEmail = () => trackEmailClick("cost_guide");

const LEXI_PATH = "/projects/lexisFreshSlateCleanings";
const DEXTER_PATH = "/projects/dexter-gordy-realtor";
const LISA_PATH = "/projects/lisa-dunn-real-estate";

const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-ncs";
const textLink = `text-blue-ncs underline underline-offset-4 hover:text-lapis-lazuli ${focusRing} rounded-sm`;

const primaryButton = `inline-flex w-full items-center justify-center rounded-[10px] bg-blue-ncs-strong px-7 py-4 text-center text-base font-semibold text-white shadow-lg transition-colors hover:bg-lapis-lazuli focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white sm:w-auto`;
const secondaryButton = `inline-flex w-full items-center justify-center rounded-[10px] border border-white/25 bg-transparent px-7 py-4 text-center text-base font-semibold text-text-headings transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white sm:w-auto`;

const prose = "max-w-3xl space-y-4 text-lg leading-relaxed text-text-primary";

function ConsultButton({ className }: { className: string }) {
  return (
    <a
      href={CONSULT_CALL_URL}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      onClick={() => trackBookCallClick("cost_guide")}
    >
      Book a 30-min call
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function ExternalSourceLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className={textLink}
    >
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function Section({
  id,
  heading,
  children,
}: {
  id: string;
  heading: string;
  children: ReactNode;
}) {
  const { section: reveal } = useReveal();
  return (
    <motion.section className="mb-16" aria-labelledby={id} {...reveal}>
      <h2
        id={id}
        className="mb-6 text-3xl font-bold text-text-headings md:text-4xl"
      >
        {heading}
      </h2>
      {children}
    </motion.section>
  );
}

function BulletList({ items }: { items: ReactNode[] }) {
  return (
    <ul className="max-w-3xl space-y-3">
      {items.map((item, index) => (
        <li
          key={index}
          className="flex items-start gap-3 text-lg leading-relaxed text-text-secondary"
        >
          <span
            className="mt-2.5 h-2 w-2 shrink-0 rounded-full bg-blue-ncs"
            aria-hidden="true"
          />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

const firstAnswer = websiteCostGaFaqs[0].answer;

export default function WebsiteCostGeorgiaClient() {
  const { section: reveal } = useReveal();
  return (
    <div className="pt-32 pb-20">
      <div className="mx-auto max-w-6xl px-4 sm:px-6">
        <Breadcrumb />

        <div className="mb-16 max-w-3xl">
          <h1 className="mb-6 text-4xl font-bold text-text-headings md:text-5xl">
            {websiteCostGaH1}
          </h1>
          {websiteCostGaIntro.map((paragraph) => (
            <p
              key={paragraph}
              className="mb-4 text-lg leading-relaxed text-text-primary"
            >
              {paragraph}
            </p>
          ))}
          <div className="mt-8 flex flex-col gap-4 sm:flex-row">
            <ConsultButton className={primaryButton} />
            <Link
              href="/contact"
              className={secondaryButton}
              onClick={trackMessage}
            >
              Send me a message
            </Link>
          </div>
          <p className="mt-4 text-base text-text-secondary">
            Or call{" "}
            <a href={PHONE_HREF} className={textLink} onClick={trackPhone}>
              {PHONE_DISPLAY}
            </a>{" "}
            or email{" "}
            <a href={EMAIL_HREF} className={textLink} onClick={trackEmail}>
              {BUSINESS_EMAIL}
            </a>
            .
          </p>
        </div>

        <Section id="short-answer" heading="The short answer">
          <div className={prose}>
            <p>{firstAnswer.split(" I don’t publish")[0]}</p>
            <p className="text-text-secondary">
              The table below shows what other Georgia firms and the big DIY
              builders publish in 2026. These are market ranges from
              third-party sources, not my prices.
            </p>
          </div>

          <div
            className="mt-8 overflow-x-auto rounded-2xl border border-penn-blue bg-oxford-blue/40"
            role="region"
            aria-labelledby="ranges-caption"
            tabIndex={0}
          >
            <table className="w-full min-w-[640px] border-collapse text-left">
              <caption
                id="ranges-caption"
                className="px-5 pt-5 text-left text-sm text-text-secondary md:px-6"
              >
                Typical website costs in Georgia, as published by third
                parties (checked {WEBSITE_COST_SOURCES_CHECKED})
              </caption>
              <thead>
                <tr className="border-b border-penn-blue text-sm text-text-headings">
                  <th scope="col" className="px-5 py-4 font-semibold md:px-6">
                    Option
                  </th>
                  <th scope="col" className="px-5 py-4 font-semibold md:px-6">
                    Typical cost (third-party, 2026)
                  </th>
                  <th scope="col" className="px-5 py-4 font-semibold md:px-6">
                    What that usually means
                  </th>
                  <th scope="col" className="px-5 py-4 font-semibold md:px-6">
                    Source
                  </th>
                </tr>
              </thead>
              <tbody>
                {websiteCostMarketRanges.map((row) => (
                  <tr
                    key={row.option}
                    className="border-b border-penn-blue/60 align-top last:border-b-0"
                  >
                    <th
                      scope="row"
                      className="px-5 py-4 font-semibold text-text-headings md:px-6"
                    >
                      {row.option}
                    </th>
                    <td className="px-5 py-4 text-text-primary md:px-6">
                      {row.cost}
                    </td>
                    <td className="px-5 py-4 text-text-secondary md:px-6">
                      {row.means}
                    </td>
                    <td className="px-5 py-4 text-sm text-text-secondary md:px-6">
                      {row.sources.length === 0 ? (
                        "A common pattern; no single published range"
                      ) : (
                        <ul className="space-y-1">
                          {row.sources.map((id) => (
                            <li key={id}>
                              <ExternalSourceLink
                                href={websiteCostSources[id].url}
                              >
                                {websiteCostSources[id].publisher}
                              </ExternalSourceLink>
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-6 max-w-3xl text-sm leading-relaxed text-text-secondary">
            <h3 className="mb-2 font-semibold text-text-headings">
              Where these numbers come from
            </h3>
            <ol className="list-decimal space-y-1 pl-5">
              {websiteCostSourceOrder.map((id) => {
                const source = websiteCostSources[id];
                return (
                  <li key={id}>
                    <ExternalSourceLink href={source.url}>
                      {source.title}
                    </ExternalSourceLink>
                    , {source.publisher}, checked {WEBSITE_COST_SOURCES_CHECKED}.
                  </li>
                );
              })}
            </ol>
            <p className="mt-2">
              Builder plan prices are for yearly billing where noted and can
              vary by location. Check the official pages for today&apos;s
              numbers.
            </p>
          </div>

          <div className={`${prose} mt-8`}>
            <p>
              I don&apos;t publish a one-size price on this page. The ranges
              above are what other firms publish, not my prices. A marketing
              site is a different project from a site with portals,
              automations, or IDX. I quote a one-time build price after we
              talk, and there&apos;s an optional monthly retainer if you want
              me to manage the site.
            </p>
            <p>
              Book a free 30-minute consult and I&apos;ll walk through the work
              and give you a real quote.
            </p>
          </div>
        </Section>

        <Section id="what-changes-the-price" heading="What actually changes the price">
          <BulletList
            items={[
              <>
                <strong className="text-text-headings">
                  What the site has to do.
                </strong>{" "}
                A conversion-focused marketing site has a clear offer, fast
                pages, a layout that works on a phone, easy editing, and an
                obvious way to call or inquire. A customer or staff portal,
                appointment-reminder automations, or IDX property search is
                additional work, not a free add-on.
              </>,
              <>
                <strong className="text-text-headings">
                  How many pages, and whether they are unique.
                </strong>{" "}
                A one-page site is less work than a page for each service and
                each town you serve.
              </>,
              <>
                <strong className="text-text-headings">
                  Who writes the words and supplies the photos.
                </strong>{" "}
                If you hand me finished text and photos, the quote is different
                than if I&apos;m writing the copy or helping you find images.
              </>,
              <>
                <strong className="text-text-headings">
                  Custom design versus a template.
                </strong>{" "}
                A template or DIY builder is cheaper up front. A custom site is
                built around how your business actually works. If a simple site
                builder is enough for what you need, I&apos;ll tell you.
              </>,
              <>
                <strong className="text-text-headings">
                  Finishing the work.
                </strong>{" "}
                I don&apos;t stop until it works the way you expect. That means
                regular check-ins, fixing what feels off, and staying after
                launch, so the quote covers finishing the job, not a quick
                handoff.
              </>,
            ]}
          />

          <div className="mt-10 max-w-3xl rounded-2xl border border-penn-blue bg-oxford-blue/40 p-6 md:p-8">
            <h3 className="mb-4 text-xl font-bold text-text-headings">
              Ongoing costs, and how I charge
            </h3>
            <div className="space-y-4 leading-relaxed text-text-primary">
              <p>
                Every website has running costs after launch: a domain,
                hosting, security, and updates. On Wix or Squarespace, hosting
                is bundled into the monthly plan. For a site I build, it works
                like this:
              </p>
              <ul className="list-disc space-y-2 pl-5 text-text-secondary">
                <li>
                  The build itself is a one-time price, quoted after the
                  consult.
                </li>
                <li>
                  There&apos;s an optional monthly retainer if you want me to
                  manage the site. It covers hosting, maintenance, and the
                  domain. Managing it for you is what I prefer, but it
                  isn&apos;t required.
                </li>
                <li>
                  If you don&apos;t already own a domain, I buy it for you
                  through my Vercel account.
                </li>
              </ul>
              <p className="font-semibold text-text-headings">
                There&apos;s no lock-in. If you later want to leave and manage
                the site yourself, I hand over the domain and hosting.
              </p>
            </div>
          </div>
        </Section>

        <Section
          id="brochure-vs-more"
          heading="A brochure site versus a site that has to do more"
        >
          <div className={prose}>
            <p>
              A typical marketing site for a local business is the core of what
              I build: a clear offer, fast load times, a layout that works on a
              phone, easy editing, SEO-minded structure, and an obvious way to
              call or inquire. That&apos;s the{" "}
              <Link href="/services" className={textLink}>
                website development work on my services page
              </Link>
              .
            </p>
            <p>
              The quote changes when the site has to run part of the business.
              These are real examples of bigger work:
            </p>
          </div>
          <div className="mt-6">
            <BulletList
              items={[
                <>
                  <strong className="text-text-headings">
                    Customer and staff portals, booking, and one-button
                    appointment reminders.
                  </strong>{" "}
                  For a local cleaning company I built customer and employee
                  portals, booking, scheduling, estimate requests, and text
                  reminders tied to her calendar. See the{" "}
                  <Link href={LEXI_PATH} className={textLink}>
                    Lexi&apos;s Fresh Slate Cleanings project
                  </Link>
                  .
                </>,
                <>
                  <strong className="text-text-headings">
                    Custom IDX property search.
                  </strong>{" "}
                  I&apos;m an approved IDX vendor with access to Georgia MLS
                  and Central Georgia MLS. Pricing for that work is on request;
                  details are on the{" "}
                  <Link href={IDX_PATH} className={textLink}>
                    IDX page
                  </Link>
                  .
                </>,
                <>
                  <strong className="text-text-headings">
                    Automations, integrations, and a Tech Stack Review.
                  </strong>{" "}
                  These are listed on my{" "}
                  <Link href="/services" className={textLink}>
                    services page
                  </Link>
                  , and each one changes what a quote covers.
                </>,
              ]}
            />
          </div>
          <p className="mt-6 max-w-3xl text-lg leading-relaxed text-text-primary">
            The right next step is a conversation about what your site has to
            do, not a guess from a blog table.
          </p>
        </Section>

        <Section
          id="macon-warner-robins"
          heading="Website cost in Macon and Warner Robins"
        >
          <div className={prose}>
            <p>
              I work with owners in Macon, Warner Robins, Perry, and Byron, and
              the way I price a project is the same in each of those towns. A
              site for a Macon shop or a Warner Robins service business is
              quoted on its scope: what it has to do, how many pages it needs,
              and whether it includes portals, automations, or IDX.
            </p>
            <p>
              {PHONE_DISPLAY} is a real local line. If you want to read about
              how I work with local owners rather than what a site costs, start
              with{" "}
              <Link href={WEBSITE_DESIGN_MG_PATH} className={textLink}>
                website design in Middle Georgia
              </Link>
              .
            </p>
          </div>
        </Section>

        <Section
          id="diy-vs-custom"
          heading="DIY builders, cheap monthly packages, and a custom site"
        >
          <div className={prose}>
            <p>
              <strong className="text-text-headings">
                A DIY builder can be enough.
              </strong>{" "}
              For a one-page placeholder or a simple brochure, a site builder
              may be all you need. If a simpler or cheaper option makes more
              sense for you, I&apos;ll tell you.
            </p>
            <p>
              <strong className="text-text-headings">
                What the builders cost.
              </strong>{" "}
              On their official pricing pages, Wix paid plans start at $17 a
              month (Light, billed yearly), and Squarespace&apos;s Basic plan
              is $19 a month billed annually or $25 a month billed monthly.
              Hosting is included. Add-on apps, store fees, and your own time
              are extra.
            </p>
            <p>
              <strong className="text-text-headings">
                Monthly website packages exist in Georgia too.
              </strong>{" "}
              Some shops charge a low launch fee and then a monthly plan that
              bundles hosting and care for a small packaged site. If you need a
              basic site online and don&apos;t want to build it yourself, that
              can be a reasonable choice.
            </p>
            <p>
              <strong className="text-text-headings">
                When a custom build is worth talking about:
              </strong>
            </p>
          </div>
          <div className="mt-4">
            <BulletList
              items={[
                "Your business has outgrown a template, or the template is fighting the way you work.",
                "You need something a builder doesn’t do well, such as a client portal, staff tools, one-button appointment reminders, or IDX search on your own domain.",
                "You want to work directly with the person building it, and keep going until it works the way you expect.",
              ]}
            />
          </div>
          <p className="mt-6 max-w-3xl text-lg leading-relaxed text-text-secondary">
            Who this is not for: if a Wix or Squarespace site, or a simple
            monthly package, already does what you need, you may not need a
            custom build.
          </p>
        </Section>

        <Section id="how-different" heading="How working with me is different">
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            {[
              {
                title: "You work with me",
                body: "One person, from the first call through launch and after.",
              },
              {
                title: "Plain English, no surprises",
                body: "Clear scope, honest timelines, and straightforward communication. No jargon and no hidden fees. I’ll give you a realistic timeline on the call once I understand the scope.",
              },
              {
                title: "I will tell you if you need more than a website, or less",
                body: "I price things fairly, and if a simpler or cheaper option makes more sense for you, I’ll tell you.",
              },
              {
                title: "I don't stop until it works the way you expect",
                body: "That means regular check-ins, fixing what feels off, and staying with the work after launch.",
              },
            ].map((item) => (
              <div
                key={item.title}
                className="rounded-2xl border border-penn-blue bg-oxford-blue/40 p-6 md:p-8"
              >
                <h3 className="mb-3 text-xl font-bold text-text-headings">
                  {item.title}
                </h3>
                <p className="leading-relaxed text-text-secondary">
                  {item.body}
                </p>
              </div>
            ))}
          </div>
        </Section>

        <Section id="work" heading="Work that shows why the quote changes">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <article className="rounded-2xl border border-penn-blue bg-oxford-blue/40 p-6 md:p-8">
              <h3 className="mb-3 text-xl font-bold text-text-headings">
                <Link href={LEXI_PATH} className={`${textLink} no-underline`}>
                  Lexi&apos;s Fresh Slate Cleanings
                </Link>
              </h3>
              <p className="mb-4 leading-relaxed text-text-primary">
                Portals, booking, and one-button reminders: a different project
                from a brochure site.
              </p>
              <blockquote className="border-l-2 border-blue-ncs pl-4 text-text-secondary">
                <p className="leading-relaxed">
                  “Working with Kyle Greer on my company&apos;s customized
                  website has truly transformed the way I run my business. The
                  website he created didn&apos;t just improve our online
                  presence—it completely streamlined our daily operations.”
                </p>
                <footer className="mt-2 text-sm">
                  Alexis Baker, Owner, Lexi&apos;s Fresh Slate Cleanings
                </footer>
              </blockquote>
            </article>

            <article className="rounded-2xl border border-penn-blue bg-oxford-blue/40 p-6 md:p-8">
              <h3 className="mb-3 text-xl font-bold text-text-headings">
                <Link href={DEXTER_PATH} className={`${textLink} no-underline`}>
                  Dexter Gordy Realtor
                </Link>
              </h3>
              <p className="mb-4 leading-relaxed text-text-primary">
                A custom realtor website with IDX search across Central Georgia
                MLS and Georgia MLS, on his own domain at{" "}
                <ExternalSourceLink href="https://dextergordyrealtor.net">
                  dextergordyrealtor.net
                </ExternalSourceLink>
                .
              </p>
              <p className="leading-relaxed text-text-secondary">
                IDX work is quoted on request. See the{" "}
                <Link href={IDX_PATH} className={textLink}>
                  IDX page
                </Link>
                .
              </p>
            </article>

            <article className="rounded-2xl border border-penn-blue bg-oxford-blue/40 p-6 md:p-8">
              <h3 className="mb-3 text-xl font-bold text-text-headings">
                <Link href={LISA_PATH} className={`${textLink} no-underline`}>
                  Lisa Dunn Real Estate
                </Link>
              </h3>
              <p className="leading-relaxed text-text-primary">
                A bilingual English and Spanish site with Central Georgia MLS
                search for Lisa Rodriguez Dunn of CENTURY 21 Homes &amp;
                Investments, launched November 4, 2026, at{" "}
                <ExternalSourceLink href="https://lisardunnrealtor.com">
                  lisardunnrealtor.com
                </ExternalSourceLink>
                .
              </p>
            </article>
          </div>
          <p className="mt-6 text-text-secondary">
            More work lives on the{" "}
            <Link href="/projects" className={textLink}>
              projects page
            </Link>
            .
          </p>
        </Section>

        <motion.section
          className="mb-16"
          aria-labelledby="how-a-project-works"
          {...reveal}
        >
          <h2
            id="how-a-project-works"
            className="mb-6 text-3xl font-bold text-text-headings md:text-4xl"
          >
            How a project works
          </h2>
          <ol className="grid list-none grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-4">
            {websiteCostGaSteps.map((step) => (
              <li
                key={step.number}
                className="flex flex-col gap-3.5 rounded-2xl border border-white/10 bg-[#0c1830] p-7"
              >
                <span
                  className="h-[3px] w-10 rounded-full bg-blue-ncs"
                  aria-hidden="true"
                />
                <span
                  className="font-mono text-4xl leading-none font-medium text-blue-ncs"
                  aria-hidden="true"
                >
                  {step.number}
                </span>
                <h3 className="text-xl font-semibold text-text-headings">
                  {step.title}
                </h3>
                <p className="text-[15px] leading-relaxed text-text-secondary">
                  {step.body}
                </p>
              </li>
            ))}
          </ol>
          <p className="mt-6 max-w-3xl text-text-secondary">
            If you later want to leave and manage the site yourself, I hand
            over the domain and hosting.
          </p>
        </motion.section>

        <Section id="faq" heading="Questions owners usually ask">
          <div className="max-w-3xl space-y-4">
            {websiteCostGaFaqs.map((faq) => (
              <details
                key={faq.question}
                className="mg-faq rounded-2xl border border-penn-blue bg-oxford-blue/40 transition-colors open:border-blue-ncs/40"
              >
                <summary className="px-5 py-4 md:px-6">
                  <h3 className="text-lg font-semibold text-text-headings md:text-xl">
                    {faq.question}
                  </h3>
                  <svg
                    className="mg-faq-chevron h-5 w-5 text-blue-ncs"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </summary>
                <p className="px-5 pb-5 leading-relaxed text-text-secondary md:px-6">
                  {faq.answer}
                </p>
              </details>
            ))}
          </div>
        </Section>

        <motion.section
          className="rounded-3xl border border-blue-ncs/20 bg-blue-ncs/10 p-8 text-center md:p-14"
          aria-labelledby="lets-talk"
          {...reveal}
        >
          <h2
            id="lets-talk"
            className="mb-4 text-3xl font-bold text-text-headings md:text-4xl"
          >
            Let&apos;s talk about what your site would take
          </h2>
          <p className="mx-auto mb-8 max-w-2xl text-lg leading-relaxed text-text-primary">
            I&apos;ll walk through the work with you and quote it honestly,
            including when a simpler option is enough. Hard problems welcome.
          </p>
          <div className="flex flex-col justify-center gap-4 sm:flex-row">
            <ConsultButton className={primaryButton} />
            <Link
              href="/contact"
              className={secondaryButton}
              onClick={trackMessage}
            >
              Send me a message
            </Link>
            <a
              href={PHONE_HREF}
              className={secondaryButton}
              onClick={trackPhone}
            >
              Call {PHONE_DISPLAY}
            </a>
          </div>
          <p className="mt-6 text-text-secondary">
            Or email{" "}
            <a href={EMAIL_HREF} className={textLink} onClick={trackEmail}>
              {BUSINESS_EMAIL}
            </a>
            . Want the longer story first? Read{" "}
            <Link href="/about" className={textLink}>
              about me
            </Link>
            .
          </p>
        </motion.section>
      </div>
    </div>
  );
}
