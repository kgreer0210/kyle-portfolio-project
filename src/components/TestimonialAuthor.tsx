import type { Testimonial } from "../types";

type TestimonialAuthorProps = Pick<Testimonial, "name" | "role" | "company">;

/**
 * Name, optional role, and optional company for a Google review. A missing or
 * blank role or company is skipped entirely so no empty line is left behind
 * (a live review from someone outside the curated list has only a name).
 */
export default function TestimonialAuthor({
  name,
  role,
  company,
}: TestimonialAuthorProps) {
  const trimmedRole = role?.trim();
  const trimmedCompany = company?.trim();

  return (
    <>
      <p className="text-base md:text-lg font-semibold text-text-headings">
        {name}
      </p>
      {trimmedRole ? (
        <p className="text-text-secondary text-sm mt-1">{trimmedRole}</p>
      ) : null}
      {trimmedCompany ? (
        <p className="text-blue-ncs text-sm mt-1">{trimmedCompany}</p>
      ) : null}
    </>
  );
}
