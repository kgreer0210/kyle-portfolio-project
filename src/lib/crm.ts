import type {
  BillingType,
  OnboardingStepDefinition,
  OnboardingStepField,
  OnboardingStatus,
  ProfileRole,
  TicketCategory,
  TicketPriority,
  TicketStatus,
} from "@/types/crm";

export const ticketAttachmentBucket = "ticket-attachments";
export const maxTicketAttachmentBytes = 10 * 1024 * 1024;
export const maxTicketAttachmentsPerSubmission = 5;

/**
 * A new portal Ticket was saved but its files didn't upload. The route
 * returns it as `attachmentError`; the Ticket page shows it after
 * `?attachments=failed` (never the message itself in a URL).
 */
export const newTicketAttachmentsFailedMessage =
  "Your ticket was created, but the attachments didn't upload. Please attach them again in a reply.";

const fallbackSiteUrl = "https://www.kygrsolutions.com";

// Browsers read "\" as "/" and drop tabs and newlines when parsing a URL.
const backslashOrControlCharacter = /[\\\u0000-\u001F\u007F-\u009F]/;

function siteOrigin(): string {
  try {
    const { origin, protocol } = new URL(getSiteUrl());
    return protocol === "https:" || protocol === "http:" ? origin : fallbackSiteUrl;
  } catch {
    return fallbackSiteUrl;
  }
}

/**
 * Accept only same-origin absolute paths for post-authentication redirects.
 * Callers navigate to the value as given, so its query and hash are kept.
 */
export function isSafeInternalPath(value: string | null | undefined): value is string {
  // A repeated `?next=` reaches the page as an array.
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) {
    return false;
  }
  if (backslashOrControlCharacter.test(value)) return false;

  const origin = siteOrigin();
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return false;
  }

  // "/.//evil.com" parses as same-origin, but its normalized path is
  // "//evil.com", which leaves the site when resolved again.
  return (
    url.origin === origin &&
    url.pathname.startsWith("/") &&
    !url.pathname.startsWith("//")
  );
}

export const onboardingSteps: OnboardingStepDefinition[] = [
  {
    key: "account-setup",
    title: "Account Setup",
    description: "Confirm your main contact information and preferred owner.",
    fields: [
      {
        key: "primary_contact_name",
        label: "Primary contact name",
        type: "text",
        placeholder: "Who should we treat as the day-to-day lead?",
        helpText:
          "The person we'll work with day-to-day. Usually the owner, operations lead, or whoever is on point for this engagement. First and last name is fine.",
      },
      {
        key: "primary_contact_title",
        label: "Primary contact title",
        type: "text",
        placeholder: "Owner, operations manager, marketing lead, etc.",
        helpText:
          "Their role at the company — e.g. Owner, Operations Manager, Marketing Director. Helps us know who's making which decisions.",
      },
      {
        key: "primary_contact_phone",
        label: "Primary contact phone",
        type: "text",
        placeholder: "Best number for urgent issues",
        helpText:
          "Best number to reach this person, especially for urgent issues. A direct line or mobile is more useful than a main office number.",
      },
    ],
  },
  {
    key: "company-profile",
    title: "Company Profile",
    description: "Capture the core business details we should reference.",
    fields: [
      {
        key: "company_name",
        label: "Company name",
        type: "text",
        placeholder: "Legal or operating company name",
        helpText:
          "Legal or operating name of your business — whatever you'd put on an invoice.",
      },
      {
        key: "company_website",
        label: "Company website",
        type: "url",
        placeholder: "https://example.com",
        helpText:
          "Your main public website, including https://. If you have multiple sites, the one customers find first.",
      },
      {
        key: "company_overview",
        label: "Company overview",
        type: "textarea",
        placeholder: "What does the business do and who does it serve?",
        helpText:
          "A short description of what your business does, who you serve, and what sets you apart. 2–4 sentences. We'll reference this when we describe your business anywhere we build for you.",
      },
    ],
  },
  {
    key: "business-context",
    title: "Business Context & Goals",
    description:
      "Document your current setup, pain points, and what success looks like.",
    fields: [
      {
        key: "current_stack",
        label: "Current software and tools",
        type: "textarea",
        placeholder:
          "Website, CRM, payment tools, internal systems, integrations",
        helpText:
          "The software you use today — website platform, CRM, email/SMS, payments, scheduling, internal systems. Anything we'd need to integrate with, replace, or hand back at the end.",
      },
      {
        key: "operational_pain_points",
        label: "Operational pain points",
        type: "textarea",
        placeholder: "What is slowing the team down today?",
        helpText:
          "What's slowing your team down or costing you money? Manual data entry, dropped leads, scheduling chaos, customers waiting on hold — the things that, if fixed, would have the biggest impact.",
      },
      {
        key: "support_hours",
        label: "Preferred support hours",
        type: "radio",
        options: [
          "Mon–Fri, 9am–5pm ET",
          "Mon–Fri, 8am–6pm ET",
          "24/7",
          "Custom",
        ],
        helpText:
          "When should our team be available to respond to you and your customers? Pick the closest match, or choose Custom for split shifts or unusual hours.",
      },
      {
        key: "project_goals",
        label: "Goals for this engagement",
        type: "textarea",
        placeholder: "What does success look like over the next 3-6 months?",
        helpText:
          'What does success look like in 3–6 months? Be specific — e.g. "cut booking time in half", "launch a new site by Q3", "capture 50% more leads from the contact form". Outcomes, not features.',
      },
      {
        key: "launch_priorities",
        label: "Top launch priorities",
        type: "textarea",
        placeholder: "Most important deliverables, fixes, or improvements",
        helpText:
          "The first things that need to be live or fixed. List them in rough priority order — must-haves before nice-to-haves.",
      },
      {
        key: "known_constraints",
        label: "Known constraints",
        type: "checkboxes",
        options: ["Budget", "Timeline", "Compliance", "Approvals", "None"],
        helpText:
          "Anything that limits how we plan? Tick all that apply — fixed budget, hard deadline, regulated industry, or approval steps that slow things down.",
      },
    ],
  },
  {
    key: "systems-and-access",
    title: "Systems & Communication",
    description:
      "Tell us about the tools we'll need access to and how you prefer to work.",
    fields: [
      {
        key: "required_accounts",
        label: "Accounts and services involved",
        type: "textarea",
        placeholder:
          "Domains, hosting, analytics, APIs, repos, app stores, etc.",
        helpText:
          "Accounts we'll need access to — domain registrar, hosting, Google/Microsoft workspace, analytics, GitHub, app stores, payment processors, any APIs you use.",
      },
      {
        key: "credential_process",
        label: "How access should be shared",
        type: "textarea",
        placeholder:
          "Password manager, delegated access, temporary accounts, etc.",
        helpText:
          'How you prefer to share access. Examples: "Add Kyle as a delegated user", "1Password shared vault", "temporary admin account I\'ll deactivate after launch". Avoid emailing passwords.',
      },
      {
        key: "asset_locations",
        label: "Where key assets live",
        type: "textarea",
        placeholder:
          "Brand files, documentation, recordings, source files, credentials",
        helpText:
          'Where brand assets, source files, recordings, and documentation live. Examples: "Logos in Google Drive", "product photos in Dropbox", "old site backup on the server". Saves us bothering you for each file.',
      },
      {
        key: "preferred_channel",
        label: "Preferred communication channel",
        type: "radio",
        options: ["Email", "Portal tickets", "Phone", "Slack", "Other"],
        helpText:
          "How you'd like to communicate day-to-day. The portal is best for tickets and project work; email and Slack are good for quick threads; phone is best for urgent issues.",
      },
      {
        key: "decision_makers",
        label: "Decision makers and approvers",
        type: "person_list",
        helpText:
          'Who needs to sign off on major decisions or review work before launch? Add a row per person — name on the left, role and what they approve on the right. Use "+ Add another" for as many people as needed.',
      },
      {
        key: "escalation_notes",
        label: "Escalation notes",
        type: "textarea",
        placeholder: "How should urgent issues be escalated?",
        helpText:
          'If something is on fire, who do we call and how? After-hours phone, backup contact, or what counts as "on fire" (site down, payments failing). The rare-but-critical playbook.',
      },
    ],
  },
  {
    key: "review-and-submit",
    title: "Review and Submit",
    description: "Summarize anything else we should know before kickoff.",
    fields: [
      {
        key: "final_notes",
        label: "Final notes",
        type: "textarea",
        placeholder: "Anything else you want us to know before we begin?",
        helpText:
          "Anything else we should know before we start? Things you've tried that didn't work, internal politics, upcoming changes, or just stuff that's been on your mind.",
      },
    ],
  },
];

export const ticketStatusLabels: Record<TicketStatus, string> = {
  open: "Open",
  waiting_on_client: "Waiting on client",
  done: "Done",
};

export const ticketPriorities: TicketPriority[] = [
  "low",
  "normal",
  "high",
  "urgent",
];

export const ticketPriorityLabels: Record<TicketPriority, string> = {
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

export const ticketCategories: TicketCategory[] = [
  "website",
  "automation",
  "ai_voice",
  "hosting",
  "billing",
  "other",
];

export const ticketCategoryLabels: Record<TicketCategory, string> = {
  website: "Website",
  automation: "Automation",
  ai_voice: "AI voice",
  hosting: "Hosting",
  billing: "Billing",
  other: "Other",
};

export const billingTypes: BillingType[] = [
  "trade",
  "monthly_plan",
  "per_project",
];

export const billingTypeLabels: Record<BillingType, string> = {
  trade: "Trade agreement",
  monthly_plan: "Monthly plan",
  per_project: "Per project",
};

export function isBillingType(value: string): value is BillingType {
  return (billingTypes as string[]).includes(value);
}

export function formatCurrency(amount?: number | null): string {
  if (amount === null || amount === undefined || Number.isNaN(amount)) {
    return "";
  }

  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(amount);
}

export function isTicketPriority(value: string): value is TicketPriority {
  return (ticketPriorities as string[]).includes(value);
}

export function isTicketCategory(value: string): value is TicketCategory {
  return (ticketCategories as string[]).includes(value);
}

/** Not Done yet: the portal's and admin's "open" view. */
export const activeTicketStatuses: TicketStatus[] = ["open", "waiting_on_client"];

export const onboardingStatusLabels: Record<OnboardingStatus, string> = {
  not_started: "Not started",
  in_progress: "In progress",
  submitted: "Submitted",
  completed: "Completed",
  reopened: "Needs updates",
  skipped_legacy: "Skipped",
};

export function formatFieldValue(
  field: Pick<OnboardingStepField, "type">,
  rawValue: string,
): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";

  if (field.type === "person_list") {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        const lines = parsed
          .map((entry) => {
            if (entry && typeof entry === "object") {
              const obj = entry as Record<string, unknown>;
              const name = typeof obj.name === "string" ? obj.name.trim() : "";
              const role = typeof obj.role === "string" ? obj.role.trim() : "";
              if (!name && !role) return "";
              if (name && role) return `${name} — ${role}`;
              return name || role;
            }
            return "";
          })
          .filter(Boolean);
        return lines.join("\n");
      }
    } catch {
      // Legacy textarea content — return as-is.
    }
  }

  return trimmed;
}

export function validateAttachmentSelection(files: File[]): string | null {
  if (files.length > maxTicketAttachmentsPerSubmission) {
    return `You can attach up to ${maxTicketAttachmentsPerSubmission} files.`;
  }

  const tooLarge = files.find((file) => file.size > maxTicketAttachmentBytes);

  if (tooLarge) {
    return `${tooLarge.name} exceeds the ${formatFileSize(
      maxTicketAttachmentBytes,
    )} per-file limit.`;
  }

  return null;
}

export function formatFileSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) {
    return "";
  }

  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Pick the first free slug for `base`, appending -2, -3, … when `taken`
 * already holds it. `taken` should contain every existing slug that starts
 * with `base`.
 */
export function pickUniqueSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) {
    return base;
  }

  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function getSiteUrl(): string {
  return process.env.NEXT_PUBLIC_SITE_URL || fallbackSiteUrl;
}

export function getAdminNotificationEmails(): string[] {
  const emails = new Set<string>();
  const contactEmail = process.env.CONTACT_EMAIL;
  const configuredAdmins = process.env.CRM_ADMIN_EMAILS;

  if (contactEmail) {
    emails.add(normalizeEmail(contactEmail));
  }

  if (configuredAdmins) {
    configuredAdmins
      .split(",")
      .map((entry) => normalizeEmail(entry))
      .filter(Boolean)
      .forEach((entry) => emails.add(entry));
  }

  return [...emails];
}

export function isAdminEmail(email?: string | null): boolean {
  if (!email) {
    return false;
  }

  return getAdminNotificationEmails().includes(normalizeEmail(email));
}

export function getDefaultRouteForRole(role: ProfileRole): string {
  return role === "admin" ? "/admin" : "/portal";
}

export function formatDateTime(value?: string | null): string {
  if (!value) {
    return "N/A";
  }

  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}
