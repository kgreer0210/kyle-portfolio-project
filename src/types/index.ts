export interface Screenshot {
  id: string;
  title: string;
  description: string;
  image: string;
  features: string[];
  /**
   * Shape of the screenshot. Defaults to landscape (desktop shots). A
   * portrait shot, such as a phone view, is framed from the top instead of
   * being center-cropped into the landscape thumbnail.
   */
  orientation?: "landscape" | "portrait";
}

export interface Project {
  id: string;
  title: string;
  description: string;
  image: string;
  technologies: string[];
  liveUrl?: string;
  // "coming-soon" renders a non-linked placeholder card and has no detail page.
  status?: "completed" | "in-progress" | "planned" | "coming-soon";
  role?: string;
  challenge?: string;
  outcome?: string;
  // Short contextual link shown on the project page only. Keep it out of
  // description/outcome, which feed the visitor assistant.
  idxLink?: { text: string; linkLabel: string; href: string };
  backendShowcase?: {
    available: boolean;
    title?: string;
    subtitle?: string;
    description: string;
    screenshots: Screenshot[];
  };
}

export interface Service {
  title: string;
  description?: string;
  points: string[];
  icon?: string;
}

export interface Skill {
  title: string;
  skills: string;
}

/**
 * A Google review as the site shows it. Live reviews come from the Google
 * Business Profile; the static list in `src/data/testimonials.ts` is both the
 * fallback and the overlay that adds role, company, and excerpt by name.
 */
export interface Testimonial {
  id: number | string;
  name: string;
  role?: string;
  quote: string | string[];
  /** A short verbatim substring of `quote`, shown before the full review. */
  excerpt?: string;
  company?: string;
  /** Star rating, 1 to 5. Omitted when unknown. */
  rating?: number;
  /** When the review was left, as an ISO 8601 date. Omitted when unknown. */
  date?: string;
}

/** The Google Business Profile's overall rating, shown only on live data. */
export interface ReviewSummary {
  averageRating: number;
  totalReviewCount: number;
}

export interface NavItem {
  label: string;
  href: string;
}


