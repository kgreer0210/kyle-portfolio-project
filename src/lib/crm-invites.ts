import type { AuthError, SupabaseClient } from "@supabase/supabase-js";
import { getSiteUrl, normalizeEmail } from "@/lib/crm";
import { sendPortalAccessLinkEmail } from "@/lib/crm-notifications";
import { isProfileDisabled } from "@/lib/profileStatus";
import { errorSummary, safeOperationError } from "@/lib/safeError";
import { createAdminSupabaseClient } from "@/lib/supabase";
import type { CrmProfile } from "@/types/crm";

/**
 * Portal invitations, sent or resent by an admin from the client record.
 *
 * An address that already has a profile, found by the stored email or by the
 * address its account signs in with, is checked first (disabled, or a member
 * of a different client only) and its membership is saved before any email
 * goes out. A brand-new address goes straight to `inviteUserByEmail`, which
 * creates the auth user and emails in one step, so its profile and
 * membership can only be saved afterwards.
 *
 * `inviteUserByEmail` works for new and never-confirmed auth users. For a
 * confirmed one we fall back to a one-time magic link delivered through
 * Resend, which lands on the same /auth/callback handler and still routes
 * never-activated users to passkey/password setup.
 */

export type InviteMethod = "invite" | "magiclink";

export interface InviteClientArgs {
  organizationId: string;
  email: string;
  fullName: string;
  organizationName: string;
}

export interface InviteClientResult {
  userId: string;
  method: InviteMethod;
}

/** A refusal or failure whose message is written for the admin. */
export class InviteError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "InviteError";
  }
}

const PROFILE_COLUMNS = "id, email, status";
type InviteProfile = Pick<CrmProfile, "id" | "email" | "status">;

interface Membership {
  organization_id: string;
  organizations?: { name?: string | null } | null;
}

const SEND_FAILED_MESSAGE = "The portal access email couldn't be sent. Please try again.";
const MISMATCH_MESSAGE =
  "This email doesn't match the sign-in address on the person's portal account, so no invite was sent.";

function isAlreadyRegisteredError(error: AuthError | null): boolean {
  if (!error) return false;
  if (error.code === "email_exists" || error.code === "user_already_exists") return true;
  const normalized = (error.message || "").toLowerCase();
  return (
    normalized.includes("already been registered") ||
    normalized.includes("already registered") ||
    normalized.includes("already exists")
  );
}

function authFailure(operation: string, error: AuthError | null): InviteError {
  console.error("Client invite auth error:", errorSummary(safeOperationError(operation, error)));
  if (error?.status === 429 || error?.code === "over_email_send_rate_limit") {
    return new InviteError(
      "Too many invite emails were sent recently. Wait a while and try again.",
      429,
    );
  }
  if (error?.code === "validation_failed" || error?.code === "email_address_invalid") {
    return new InviteError(
      "This client's contact email isn't a valid address, so no invite was sent.",
      400,
    );
  }
  return new InviteError(SEND_FAILED_MESSAGE, 502);
}

/** Older invites stored the address as typed, so match ignoring case. */
async function findProfilesByEmail(supabase: SupabaseClient, email: string) {
  const { data, error } = await supabase
    .from("profiles")
    .select(PROFILE_COLUMNS)
    .ilike("email", email.replace(/[\\%_]/g, (match) => `\\${match}`));
  if (error) throw safeOperationError("findInviteProfile", error);
  // PostgREST also reads `*` as a wildcard.
  return ((data || []) as InviteProfile[]).filter(
    (profile) => normalizeEmail(profile.email) === email,
  );
}

async function findProfileById(supabase: SupabaseClient, userId: string) {
  const { data, error } = await supabase
    .from("profiles")
    .select(PROFILE_COLUMNS)
    .eq("id", userId)
    .maybeSingle();
  if (error) throw safeOperationError("readInviteProfile", error);
  return data as InviteProfile | null;
}

/** The stored email can be out of date, so also match the sign-in address. */
async function findProfilesBySignInEmail(supabase: SupabaseClient, email: string) {
  const { data, error } = await supabase.rpc("find_invite_profile_ids", { p_email: email });
  if (error || !Array.isArray(data)) throw safeOperationError("findInviteAccount", error);
  const profiles = await Promise.all(
    (data as string[]).map((userId) => findProfileById(supabase, userId)),
  );
  return profiles.filter((profile): profile is InviteProfile => profile !== null);
}

/** Create an `invited` profile. An existing one keeps its role and status. */
async function ensureProfile(
  supabase: SupabaseClient,
  userId: string,
  email: string,
  fullName: string,
): Promise<InviteProfile> {
  const existing = await findProfileById(supabase, userId);
  if (existing) return existing;

  const { error } = await supabase.from("profiles").upsert(
    { id: userId, email, full_name: fullName, role: "client", status: "invited" },
    { onConflict: "id", ignoreDuplicates: true },
  );
  if (error) throw safeOperationError("createInviteProfile", error);

  // Read back what is stored: a sign-in may have created it meanwhile.
  const stored = await findProfileById(supabase, userId);
  if (!stored) throw safeOperationError("createInviteProfile", null);
  return stored;
}

/**
 * Refuse an invite this profile can't get. Answers whether it is already a
 * member. `emailSent` is for a refusal that comes after the email went out.
 */
async function checkEligibility(
  supabase: SupabaseClient,
  profile: InviteProfile,
  organizationId: string,
  emailSent = false,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("organization_members")
    .select("organization_id, organizations(name)")
    .eq("user_id", profile.id)
    .order("created_at", { ascending: true });
  if (error) throw safeOperationError("readInviteMemberships", error);

  const memberships = (data || []) as Membership[];
  const isMember = memberships.some(
    (membership) => membership.organization_id.toLowerCase() === organizationId.toLowerCase(),
  );
  const other = isMember ? undefined : memberships[0];
  const otherClient = other?.organizations?.name
    ? `another client, ${other.organizations.name}`
    : "another client";

  const late = "The invite email was sent, but this person wasn't added to this client";

  if (isProfileDisabled(profile)) {
    const revoked = emailSent
      ? `Portal access for this email has been revoked. ${late}.`
      : "Portal access for this email has been revoked, so no invite was sent.";
    throw new InviteError(
      other
        ? `This email already belongs to ${otherClient}, and its portal access has been revoked. ${emailSent ? late : "No invite was sent"}. Access can only be given back with "Restore access" on that client's People tab.`
        : `${revoked} Use "Restore access" on the People tab to give it back.`,
      409,
    );
  }
  if (other) {
    throw new InviteError(
      `This email already belongs to ${otherClient}. ${emailSent ? late : "No invite was sent"}, because one portal account can be invited to only one client.`,
      409,
    );
  }
  return isMember;
}

/**
 * Check again and save in one database step, one invite per person at a
 * time, so overlapping invites can't add someone to two clients.
 */
async function saveMembership(
  supabase: SupabaseClient,
  userId: string,
  organizationId: string,
  emailSent = false,
) {
  const { data: saved, error } = await supabase.rpc("save_invite_membership", {
    p_user_id: userId,
    p_organization_id: organizationId,
  });
  if (error || typeof saved !== "boolean") throw safeOperationError("saveInviteMembership", error);
  if (saved) return;

  // Something changed since the first check: say what.
  const profile = await findProfileById(supabase, userId);
  if (profile) await checkEligibility(supabase, profile, organizationId, emailSent);
  throw safeOperationError("saveInviteMembership", null);
}

export async function inviteClientToOrganization(
  args: InviteClientArgs,
): Promise<InviteClientResult> {
  const adminSupabase = createAdminSupabaseClient();
  const redirectTo = new URL("/auth/callback", getSiteUrl()).toString();
  const email = normalizeEmail(args.email);

  /** Supabase's own invite email. Null when the address is already confirmed. */
  async function sendSupabaseInvite(): Promise<string | null> {
    const { data, error } = await adminSupabase.auth.admin.inviteUserByEmail(email, {
      redirectTo,
      data: { full_name: args.fullName },
    });
    if (!error && data?.user?.id) return data.user.id;
    if (isAlreadyRegisteredError(error)) return null;
    throw authFailure("sendSupabaseInvite", error);
  }

  /** A one-time sign-in link. Nothing is emailed yet. */
  async function createSignInLink() {
    const { data, error } = await adminSupabase.auth.admin.generateLink({
      type: "magiclink",
      email,
      options: { redirectTo },
    });
    if (error || !data?.user?.id || !data.properties?.action_link) {
      throw authFailure("createInviteLink", error);
    }
    return { userId: data.user.id, actionLink: data.properties.action_link };
  }

  /** The membership stays when this fails, so trying again resends. */
  async function sendSignInLink(link: { userId: string; actionLink: string }) {
    try {
      await sendPortalAccessLinkEmail({
        to: email,
        clientName: args.fullName,
        organizationName: args.organizationName,
        actionLink: link.actionLink,
      });
    } catch (error) {
      console.error("Client invite email error:", errorSummary(error));
      throw new InviteError(SEND_FAILED_MESSAGE, 502);
    }
    return { userId: link.userId, method: "magiclink" as const };
  }

  async function attach(userId: string, emailSent = false) {
    const profile = await ensureProfile(adminSupabase, userId, email, args.fullName);
    if (!(await checkEligibility(adminSupabase, profile, args.organizationId, emailSent))) {
      await saveMembership(adminSupabase, userId, args.organizationId, emailSent);
    }
  }

  let known = await findProfilesByEmail(adminSupabase, email);
  if (known.length === 0) known = await findProfilesBySignInEmail(adminSupabase, email);

  if (known.length > 0) {
    let isMember = false;
    for (const candidate of known) {
      isMember = await checkEligibility(adminSupabase, candidate, args.organizationId);
    }
    if (known.length > 1) throw new InviteError(MISMATCH_MESSAGE, 409);
    const [profile] = known;

    // The email goes to whichever account signs in with this address.
    const { data: found, error } = await adminSupabase.auth.admin.getUserById(profile.id);
    if (error || !found.user) throw safeOperationError("readInviteAccount", error);
    if (normalizeEmail(found.user.email ?? "") !== email) {
      throw new InviteError(MISMATCH_MESSAGE, 409);
    }

    if (!isMember) await saveMembership(adminSupabase, profile.id, args.organizationId);

    if (!found.user.email_confirmed_at && (await sendSupabaseInvite())) {
      return { userId: profile.id, method: "invite" };
    }
    const link = await createSignInLink();
    if (link.userId !== profile.id) throw new InviteError(MISMATCH_MESSAGE, 409);
    return sendSignInLink(link);
  }

  const invitedId = await sendSupabaseInvite();
  if (invitedId) {
    try {
      await attach(invitedId, true);
    } catch (error) {
      if (error instanceof InviteError) throw error;
      console.error("Client invite save error:", errorSummary(error));
      throw new InviteError(
        "The invite email was sent, but this person's access couldn't be saved. Please try again.",
        500,
      );
    }
    return { userId: invitedId, method: "invite" };
  }

  const link = await createSignInLink();
  await attach(link.userId);
  return sendSignInLink(link);
}

export async function getOrganizationMemberSummary(organizationId: string) {
  const adminSupabase = createAdminSupabaseClient();
  const { data } = await adminSupabase
    .from("organization_members")
    .select("user_id, profiles(email, status)")
    .eq("organization_id", organizationId);

  const members = (data || []) as Array<{
    user_id: string;
    profiles?: { email?: string | null; status?: string | null } | null;
  }>;

  return {
    count: members.length,
    hasActiveMember: members.some((m) => m.profiles?.status === "active"),
    emails: members
      .map((m) => m.profiles?.email)
      .filter((email): email is string => Boolean(email)),
  };
}
