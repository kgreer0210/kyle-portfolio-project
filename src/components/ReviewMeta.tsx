import type { Testimonial } from "../types";

type ReviewMetaProps = Pick<Testimonial, "rating" | "date">;

const STAR_PATH =
  "M12 2.5l2.94 5.96 6.58.96-4.76 4.64 1.12 6.55L12 17.52l-5.88 3.09 1.12-6.55L2.48 9.42l6.58-.96L12 2.5z";

// UTC so the server render and the browser always show the same month.
const monthYear = new Intl.DateTimeFormat("en-US", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * A Google review's star rating and the month it was left. Either part is
 * skipped when unknown, and nothing renders when both are.
 */
export default function ReviewMeta({ rating, date }: ReviewMetaProps) {
  const stars =
    typeof rating === "number" && rating >= 1 && rating <= 5
      ? Math.round(rating)
      : null;
  const time = date ? new Date(date) : null;
  const validTime = time && !Number.isNaN(time.getTime()) ? time : null;
  if (stars === null && !validTime) return null;

  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
      {stars !== null ? (
        <span
          role="img"
          aria-label={`Rated ${stars} out of 5`}
          className="flex items-center gap-0.5"
        >
          {[1, 2, 3, 4, 5].map((n) => (
            <svg
              key={n}
              className={`w-4 h-4 ${n <= stars ? "text-blue-ncs" : "text-penn-blue"}`}
              fill="currentColor"
              viewBox="0 0 24 24"
              focusable="false"
            >
              <path d={STAR_PATH} />
            </svg>
          ))}
        </span>
      ) : null}
      {validTime && date ? (
        <time dateTime={date} className="text-text-secondary text-sm">
          {monthYear.format(validTime)}
        </time>
      ) : null}
    </div>
  );
}
