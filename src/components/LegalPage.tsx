import type { ReactNode } from "react";
import Breadcrumb from "./Breadcrumb";

/**
 * Plain server-rendered frame for the legal and SMS pages. No reveal motion:
 * carrier reviewers must be able to read every word without JavaScript.
 */
export default function LegalPage({
  title,
  effectiveDate,
  children,
}: {
  title: ReactNode;
  effectiveDate?: string;
  children: ReactNode;
}) {
  return (
    <div className="pt-24 pb-20 lg:pt-32">
      <div className="max-w-3xl mx-auto px-4 sm:px-6">
        <Breadcrumb />
        <article className="bg-oxford-blue/90 border border-penn-blue rounded-2xl shadow-xl p-5 sm:p-8">
          <h1 className="text-3xl md:text-4xl font-bold text-text-headings">
            {title}
          </h1>
          {effectiveDate ? (
            <p className="mt-3 text-sm text-text-secondary">
              Effective: {effectiveDate}
            </p>
          ) : null}
          <div className="mt-6 space-y-5 text-base leading-relaxed text-text-secondary [&_strong]:text-text-primary [&_a]:text-blue-ncs [&_a]:underline [&_a]:underline-offset-4 [&_a:hover]:text-lapis-lazuli">
            {children}
          </div>
        </article>
      </div>
    </div>
  );
}
