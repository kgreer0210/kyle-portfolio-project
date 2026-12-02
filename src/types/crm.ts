export type ProfileRole = "admin" | "client";
export type ProfileStatus = "invited" | "active" | "disabled";
export type ClientKind = "new" | "legacy";
export type OrganizationMemberRole = "owner" | "member";
export type OnboardingMode = "standard" | "skipped_legacy";
export type OnboardingStatus =
  | "not_started"
  | "in_progress"
  | "submitted"
  | "completed"
  | "reopened"
  | "skipped_legacy";
export type TicketType = "request" | "issue";
/** A Ticket state (GLOSSARY.md): Open, Waiting on client, or Done. */
export type TicketStatus = "open" | "waiting_on_client" | "done";
export type TicketPriority = "low" | "normal" | "high" | "urgent";
export type TicketCategory =
  | "website"
  | "automation"
  | "ai_voice"
  | "hosting"
  | "billing"
  | "other";
export type TicketMessageVisibility = "public" | "internal";
/**
 * How a Ticket or a reply arrived (GLOSSARY.md, "Channel"). Portal and Email
 * are live; Text is reserved for the Business-number work.
 */
export type TicketChannel = "portal" | "email" | "text";
export type BillingType = "trade" | "monthly_plan" | "per_project";

export interface TicketSummary {
  id: string;
  organization_id: string;
  type: TicketType;
  channel?: TicketChannel;
  status: TicketStatus;
  priority: TicketPriority;
  category: TicketCategory | null;
  title: string;
  last_activity_at: string;
  created_at: string;
  ai_triaged_at?: string | null;
  cost_amount?: number | null;
  organizations?: { name: string } | null;
}

export interface CrmProfile {
  id: string;
  email: string;
  full_name: string | null;
  role: ProfileRole;
  status: ProfileStatus;
  created_at?: string;
  updated_at?: string;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  client_kind: ClientKind;
  billing_type?: BillingType | null;
  primary_contact_name: string | null;
  primary_contact_email: string | null;
  notes: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface OrganizationMembership {
  organization_id: string;
  role: OrganizationMemberRole;
  organizations?: OrganizationSummary | null;
}

export interface OnboardingStepField {
  key: string;
  label: string;
  type:
    | "text"
    | "textarea"
    | "url"
    | "radio"
    | "checkboxes"
    | "person_list";
  placeholder?: string;
  options?: string[];
  helpText?: string;
}

export interface OnboardingStepDefinition {
  key: string;
  title: string;
  description: string;
  fields: OnboardingStepField[];
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export type ProjectStatus = "active" | "paused" | "done";
export type ProjectRequestKind = "material" | "access" | "decision" | "info";
export type ProjectRequestStatus = "open" | "later" | "done";

export interface Project {
  id: string;
  organization_id: string;
  title: string;
  summary: string | null;
  status: ProjectStatus;
  start_date: string | null;
  target_date: string | null;
  contract_amount: number | null;
  deposit_percent: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectMilestone {
  id: string;
  project_id: string;
  organization_id: string;
  title: string;
  description: string | null;
  position: number;
  due_date: string | null;
}

export interface ProjectTask {
  id: string;
  project_id: string;
  organization_id: string;
  milestone_id: string | null;
  title: string;
  position: number;
  client_visible: boolean;
  done_at: string | null;
}

export interface ProjectRequest {
  id: string;
  project_id: string;
  organization_id: string;
  kind: ProjectRequestKind;
  title: string;
  instructions: string | null;
  status: ProjectRequestStatus;
  client_note: string | null;
  due_date: string | null;
  last_reminded_at: string | null;
  ticket_id: string | null;
  position: number;
  updated_at: string;
}
