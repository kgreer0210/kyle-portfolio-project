import WorkspaceTabs from "@/components/crm/WorkspaceTabs";
import Link from "next/link";
import { notFound } from "next/navigation";
import ActivityTimeline from "@/components/crm/ActivityTimeline";
import BankDocumentsPanel from "@/components/crm/BankDocumentsPanel";
import BillingTypeForm from "@/components/crm/BillingTypeForm";
import ClientInviteButton from "@/components/crm/ClientInviteButton";
import ContactPhonesForm from "@/components/crm/ContactPhonesForm";
import MemberAccessControl from "@/components/crm/MemberAccessControl";
import NotionClientLinkForm from "@/components/crm/NotionClientLinkForm";
import OrgNoteDeleteButton from "@/components/crm/OrgNoteDeleteButton";
import OrgNoteForm from "@/components/crm/OrgNoteForm";
import StatusBadge from "@/components/crm/StatusBadge";
import { activeTicketStatuses, formatDateTime, normalizeEmail } from "@/lib/crm";
import { getOrganizationActivity } from "@/lib/crm-activity";
import { requireAdminUser } from "@/lib/auth";
import type { BillingType, ProfileRole, ProfileStatus, TicketStatus } from "@/types/crm";
import { isProfileDisabled } from "@/lib/profileStatus";
import { errorSummary, safeOperationError } from "@/lib/safeError";
import { createProductionBankDocumentService } from "@/lib/bankDocuments/production";
import { easternDate } from "@/lib/bankDocuments/rules";
import { isRowId } from "@/lib/adminRouteInput";

interface ClientDetailPageProps {
  params: Promise<{
    organizationId: string;
  }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}

export default async function AdminClientDetailPage({
  params,
  searchParams,
}: ClientDetailPageProps) {
  const { organizationId } = await params;
  const { tab } = await searchParams;
  const { supabase, user } = await requireAdminUser();
  if (!isRowId(organizationId)) {
    notFound();
  }

  const [
    { data: organization },
    { data: members },
    { data: onboardingResponses },
    { data: tickets },
    { count: openTicketCount },
    { count: totalTicketCount },
    { data: notes },
    { data: phoneRows, error: phoneError },
    { data: notionLink, error: notionLinkError },
    activity,
  ] = await Promise.all([
    supabase
      .from("organizations")
      .select("*")
      .eq("id", organizationId)
      .maybeSingle(),
    supabase
      .from("organization_members")
      .select("user_id, role, profiles(full_name, email, role, status)")
      .eq("organization_id", organizationId),
    supabase
      .from("onboarding_step_responses")
      .select("id")
      .eq("organization_id", organizationId)
      .limit(1),
    supabase
      .from("tickets")
      .select("id, title, status, created_at")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false })
      .limit(8),
    supabase
      .from("tickets")
      .select("*", { count: "exact", head: true })
      .eq("organization_id", organizationId)
      .in("status", activeTicketStatuses),
    supabase
      .from("tickets")
      .select("*", { count: "exact", head: true })
      .eq("organization_id", organizationId),
    supabase
      .from("organization_notes")
      .select("id, body, created_at, profiles:author_id(full_name, email)")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false }),
    supabase
      .from("contact_phone_numbers")
      .select("contact_name, phone_e164, texting_enabled")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: true }),
    // Admin-only (RLS): clients can never read this table.
    supabase
      .from("organization_notion_links")
      .select("notion_client_url")
      .eq("organization_id", organizationId)
      .maybeSingle(),
    getOrganizationActivity(organizationId),
  ]);
  // Server-side, after the admin check above. Null (the tab says it couldn't
  // load) rather than an empty list when it fails.
  const achAuthorizations = await createProductionBankDocumentService()
    .listAuthorizations(organizationId)
    .catch((error: unknown) => {
      console.error("[bank-documents] load tab failed:", errorSummary(error));
      return null;
    });

  if (!organization) {
    notFound();
  }
  // Fail loudly rather than show an empty number list or Notion link that
  // Kyle might "fix" by saving over the real ones.
  if (phoneError) throw safeOperationError("load client phone numbers", phoneError);
  if (notionLinkError) throw safeOperationError("load client Notion link", notionLinkError);

  const organizationMembers = (members || []) as Array<{
    user_id: string;
    role: string;
    profiles?: {
      full_name?: string | null;
      email?: string | null;
      role?: ProfileRole | null;
      status?: ProfileStatus | null;
    } | null;
  }>;
  const recentTickets = (tickets || []) as Array<{
    id: string;
    title: string;
    status: TicketStatus;
    created_at?: string;
  }>;
  const adminNotes = (notes || []) as Array<{
    id: string;
    body: string;
    created_at: string;
    profiles?: { full_name?: string | null; email?: string | null } | null;
  }>;
  const contactPhones = (
    (phoneRows || []) as Array<{
      contact_name: string;
      phone_e164: string;
      texting_enabled: boolean | null;
    }>
  ).map((row) => ({
    contactName: row.contact_name,
    phoneE164: row.phone_e164,
    textingEnabled: row.texting_enabled !== false,
  }));
  const hasArchivedOnboarding = (onboardingResponses || []).length > 0;
  const lastActivityAt = activity[0]?.occurredAt;
  const hasActiveMember = organizationMembers.some(
    (member) => member.profiles?.status === "active",
  );
  const canInvite = Boolean(
    organization.primary_contact_name && organization.primary_contact_email,
  );
  // The invite route refuses a disabled profile; restoring is the way back.
  const contactEmail = normalizeEmail(organization.primary_contact_email || "");
  const contactAccessRevoked = organizationMembers.some(
    (member) =>
      isProfileDisabled(member.profiles) &&
      normalizeEmail(member.profiles?.email || "") === contactEmail,
  );

  return (
    <main className="space-y-6">
      <Link
        href="/admin/clients"
        className="inline-flex text-sm text-text-secondary hover:text-white"
      >
        ← Clients
      </Link>
      <section className="admin-panel p-6 md:p-8">
        <p className="text-xs font-medium text-blue-ncs">Client Profile</p>
        <h2 className="mt-2 text-3xl font-semibold text-white">
          {organization.name}
        </h2>
        <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4">
          <div className="rounded-lg border border-penn-blue bg-rich-black/40 p-4">
            <p className="text-xs font-medium text-text-secondary">
              Open tickets
            </p>
            <p className="mt-2 text-2xl font-semibold text-white">
              {openTicketCount || 0}
            </p>
          </div>
          <div className="rounded-lg border border-penn-blue bg-rich-black/40 p-4">
            <p className="text-xs font-medium text-text-secondary">
              Total tickets
            </p>
            <p className="mt-2 text-2xl font-semibold text-white">
              {totalTicketCount || 0}
            </p>
          </div>
          <div className="rounded-lg border border-penn-blue bg-rich-black/40 p-4">
            <p className="text-xs font-medium text-text-secondary">
              Last activity
            </p>
            <p className="mt-2 text-sm font-semibold text-white">
              {lastActivityAt ? formatDateTime(lastActivityAt) : "None yet"}
            </p>
          </div>
          <div className="rounded-lg border border-penn-blue bg-rich-black/40 p-4">
            <p className="text-xs font-medium text-text-secondary">
              Portal members
            </p>
            <p className="mt-2 text-2xl font-semibold text-white">
              {organizationMembers.length}
            </p>
            {hasArchivedOnboarding ? (
              <Link
                href={`/admin/clients/${organization.id}/onboarding`}
                className="mt-2 inline-flex text-xs font-medium text-blue-ncs transition hover:text-white"
              >
                Onboarding answers (archived)
              </Link>
            ) : null}
          </div>
        </div>
      </section>

      <WorkspaceTabs
        label="Client sections"
        initialSectionId={typeof tab === "string" ? tab : undefined}
        sections={[
          {
            id: "people",
            label: "People",
            content: (
              <div className="admin-panel p-6">
                <h3 className="text-xl font-semibold text-white">Members</h3>
                {!hasActiveMember && canInvite && contactAccessRevoked ? (
                  <p className="mt-4 text-sm leading-6 text-text-secondary">
                    Portal access for this client&apos;s contact has been
                    revoked, so no invite can be sent. Use &quot;Restore
                    access&quot; below to give it back.
                  </p>
                ) : !hasActiveMember && canInvite ? (
                  <ClientInviteButton
                    organizationId={organization.id}
                    hasMember={organizationMembers.length > 0}
                  />
                ) : null}
                <div className="mt-5 space-y-4">
                  {organizationMembers.map((member, index) => (
                    <div
                      key={`${member.profiles?.email || "member"}-${index}`}
                      className="rounded-lg border border-penn-blue bg-rich-black/40 p-4"
                    >
                      <div className="flex items-center justify-between gap-4">
                        <div>
                          <p className="font-semibold text-white">
                            {member.profiles?.full_name ||
                              member.profiles?.email ||
                              "Unknown"}
                          </p>
                          <p className="mt-1 text-sm text-text-secondary">
                            {member.profiles?.email || "No email"}
                          </p>
                        </div>
                        <div className="text-right text-xs font-medium text-text-secondary">
                          <div>{member.role}</div>
                          <div className="mt-2">
                            {member.profiles?.status || "active"}
                          </div>
                        </div>
                      </div>
                      {member.profiles?.role === "client" &&
                      member.user_id !== user.id ? (
                        <MemberAccessControl
                          organizationId={organization.id}
                          userId={member.user_id}
                          memberName={
                            member.profiles.full_name ||
                            member.profiles.email ||
                            "this member"
                          }
                          disabled={isProfileDisabled(member.profiles)}
                        />
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            ),
          },
          {
            id: "tickets",
            label: "Tickets",
            content: (
              <div className="admin-panel p-6">
                <h3 className="text-xl font-semibold text-white">
                  Recent tickets
                </h3>
                <div className="mt-5 space-y-3">
                  {recentTickets.length === 0 ? (
                    <p className="text-sm text-text-secondary">
                      No tickets yet for this client.
                    </p>
                  ) : (
                    recentTickets.map((ticket) => (
                      <Link
                        key={ticket.id}
                        href={`/admin/tickets/${ticket.id}`}
                        className="block rounded-lg border border-penn-blue bg-rich-black/40 p-4 transition hover:border-blue-ncs"
                      >
                        <div className="flex items-center justify-between gap-4">
                          <div>
                            <p className="font-semibold text-white">
                              {ticket.title}
                            </p>
                            <p className="mt-1 text-sm text-text-secondary">
                              {formatDateTime(ticket.created_at)}
                            </p>
                          </div>
                          <StatusBadge status={ticket.status} />
                        </div>
                      </Link>
                    ))
                  )}
                </div>
              </div>
            ),
          },
          {
            id: "notes",
            label: "Notes",
            content: (
              <div className="admin-panel p-6">
                <h3 className="text-xl font-semibold text-white">
                  Admin notes
                </h3>
                <p className="mt-2 text-sm text-text-secondary">
                  Private to you — clients never see these.
                </p>
                <div className="mt-5">
                  <OrgNoteForm organizationId={organization.id} />
                </div>
                <div className="mt-6 space-y-3">
                  {adminNotes.length === 0 ? (
                    <p className="text-sm text-text-secondary">No notes yet.</p>
                  ) : (
                    adminNotes.map((note) => (
                      <div
                        key={note.id}
                        className="rounded-lg border border-penn-blue bg-rich-black/40 p-4"
                      >
                        <div className="flex items-center justify-between gap-4">
                          <p className="text-xs text-text-secondary">
                            {formatDateTime(note.created_at)}
                          </p>
                          <OrgNoteDeleteButton
                            organizationId={organization.id}
                            noteId={note.id}
                          />
                        </div>
                        <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-text-primary">
                          {note.body}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ),
          },
          {
            id: "activity",
            label: "Activity",
            content: (
              <div className="admin-panel p-6">
                <h3 className="text-xl font-semibold text-white">
                  Activity timeline
                </h3>
                <p className="mt-2 text-sm text-text-secondary">
                  Tickets, replies, status changes, and notes.
                </p>
                <div className="mt-5">
                  <ActivityTimeline events={activity} />
                </div>
              </div>
            ),
          },
          {
            id: "bank-documents",
            label: "Bank documents",
            content: (
              <BankDocumentsPanel
                organizationId={organization.id}
                authorizations={achAuthorizations}
                today={easternDate(new Date())}
              />
            ),
          },
          {
            id: "details",
            label: "Contact & billing",
            content: (
              <section className="admin-panel p-6">
                {" "}
                <div className="mt-6 grid gap-4 md:grid-cols-2">
                  <div className="rounded-lg border border-penn-blue bg-rich-black/40 p-4">
                    <p className="text-xs font-medium text-text-secondary">
                      Contact
                    </p>
                    <p className="mt-2 font-semibold text-white">
                      {organization.primary_contact_name ||
                        "No contact on file"}
                    </p>
                    {organization.primary_contact_email ? (
                      <a
                        href={`mailto:${organization.primary_contact_email}`}
                        className="mt-1 block text-sm text-blue-ncs transition hover:text-white"
                      >
                        {organization.primary_contact_email}
                      </a>
                    ) : null}
                    {organization.website_url ? (
                      <a
                        href={organization.website_url}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-1 block text-sm text-text-secondary transition hover:text-white"
                      >
                        {organization.website_url}
                      </a>
                    ) : null}
                    <p className="mt-2 text-xs capitalize text-text-secondary">
                      {organization.client_kind} client · since{" "}
                      {formatDateTime(organization.created_at)}
                    </p>
                  </div>
                  <div className="rounded-lg border border-penn-blue bg-rich-black/40 p-4">
                    <p className="text-xs font-medium text-text-secondary">
                      General notes
                    </p>
                    <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-text-primary">
                      {organization.notes || "No general notes."}
                    </p>
                  </div>
                </div>
                <div className="mt-4 rounded-lg border border-penn-blue bg-rich-black/40 p-4">
                  <p className="text-xs font-medium text-text-secondary">
                    Mobile numbers
                  </p>
                  <p className="mt-2 text-sm leading-6 text-text-secondary">
                    Texts from these numbers match this client. Each number
                    can belong to only one client. The client can see their
                    own numbers. A newly saved number gets a welcome text
                    from the Business number.
                  </p>
                  <div className="mt-4">
                    <ContactPhonesForm
                      organizationId={organization.id}
                      defaultContactName={
                        organization.primary_contact_name || undefined
                      }
                      initialPhones={contactPhones}
                    />
                  </div>
                </div>
                <div className="mt-4 rounded-lg border border-penn-blue bg-rich-black/40 p-4">
                  <p className="text-xs font-medium text-text-secondary">
                    Notion Client
                  </p>
                  <p className="mt-2 text-sm leading-6 text-text-secondary">
                    Paste the link to this client&apos;s page in Notion. Each
                    new Ticket&apos;s task in HQ Tasks links to it. Private to
                    you — clients never see it.
                  </p>
                  <div className="mt-4 max-w-xl">
                    <NotionClientLinkForm
                      organizationId={organization.id}
                      initialUrl={
                        (notionLink?.notion_client_url as string | undefined) ||
                        null
                      }
                    />
                  </div>
                </div>
                <div className="mt-4 rounded-lg border border-penn-blue bg-rich-black/40 p-4">
                  <p className="text-xs font-medium text-text-secondary">
                    Billing arrangement
                  </p>
                  <p className="mt-2 text-sm leading-6 text-text-secondary">
                    Trade agreement clients get every fix priced out;
                    monthly-plan clients include small fixes but pay for major
                    work. AI ticket triage uses this to flag likely-billable
                    tickets.
                  </p>
                  <div className="mt-4 max-w-sm">
                    <BillingTypeForm
                      organizationId={organization.id}
                      currentBillingType={
                        (organization.billing_type as BillingType | null) ||
                        null
                      }
                    />
                  </div>
                </div>
              </section>
            ),
          },
        ]}
      />
    </main>
  );
}
