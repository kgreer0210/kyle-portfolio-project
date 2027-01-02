import type { SupabaseClient, User } from "@supabase/supabase-js";
import type { CrmProfile } from "@/types/crm";
import { isAdminEmail, normalizeEmail } from "@/lib/crm";
import { sendInviteAcceptedNotification } from "@/lib/crm-notifications";
import { isProfileDisabled } from "@/lib/profileStatus";
import { safeOperationError } from "@/lib/safeError";
import { createAdminSupabaseClient } from "@/lib/supabase";

const PROFILE_COLUMNS = "id, email, full_name, role, status, created_at, updated_at";
/** Tries when a concurrent request creates or activates the same profile. */
const MAX_SYNC_ATTEMPTS = 3;

type ProfileChanges = Partial<Pick<CrmProfile, "email" | "full_name" | "status">>;

export async function syncAuthenticatedProfile(user: User): Promise<CrmProfile> {
  const email = normalizeEmail(user.email ?? "");

  if (!email) {
    throw new Error("Authenticated user is missing an email address.");
  }

  const supabase = createAdminSupabaseClient();
  const metadataName: string | null =
    typeof user.user_metadata?.full_name === "string"
      ? user.user_metadata.full_name
      : null;

  let lastConflict: unknown = null;

  for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS; attempt++) {
    const { data, error: readError } = await supabase
      .from("profiles")
      .select(PROFILE_COLUMNS)
      .eq("id", user.id)
      .maybeSingle();

    // Only a successful read that finds no row means the user is new.
    if (readError) {
      throw safeOperationError("readProfile", readError);
    }

    const existingProfile = data as CrmProfile | null;
    const fullName =
      metadataName ?? (existingProfile?.full_name || email.split("@")[0]);

    if (!existingProfile) {
      // A plain insert never overwrites. Concurrent inserts can collide on
      // the primary key or on the unique email; both answer 23505.
      const { data: created, error } = await supabase
        .from("profiles")
        .insert({
          id: user.id,
          email,
          full_name: fullName,
          role: isAdminEmail(email) ? "admin" : "client",
          status: "active",
        })
        .select(PROFILE_COLUMNS)
        .single();

      if (error?.code === "23505") {
        lastConflict = error;
        continue;
      }

      if (error || !created) {
        throw safeOperationError("createProfile", error);
      }

      return created as CrmProfile;
    }

    // A disabled profile is frozen: callers refuse it, and its stored email
    // keeps excluding that address from client emails.
    if (isProfileDisabled(existingProfile)) {
      return existingProfile;
    }

    // The stored role is never rewritten, and the only status change made
    // here is invited -> active.
    const activating = existingProfile.status === "invited";
    const changes: ProfileChanges = {};
    if (email !== existingProfile.email) changes.email = email;
    if (fullName !== existingProfile.full_name) changes.full_name = fullName;
    if (activating) changes.status = "active";

    if (Object.keys(changes).length === 0) {
      return existingProfile;
    }

    let update = supabase.from("profiles").update(changes).eq("id", user.id);
    if (activating) {
      // Only the request that makes the change notifies, and a status set
      // elsewhere since the read is kept.
      update = update.eq("status", "invited");
    }

    const { data: updated, error } = await update
      .select(PROFILE_COLUMNS)
      .maybeSingle();

    if (error) {
      throw safeOperationError("updateProfile", error);
    }

    if (!updated) {
      lastConflict = null;
      continue;
    }

    const profile = updated as CrmProfile;

    if (activating && profile.role === "client") {
      await notifyInviteAccepted(supabase, profile);
    }

    return profile;
  }

  throw safeOperationError("syncProfile", lastConflict);
}

async function notifyInviteAccepted(supabase: SupabaseClient, profile: CrmProfile) {
  const { data: membership } = await supabase
    .from("organization_members")
    .select("organization_id, organizations(name)")
    .eq("user_id", profile.id)
    .limit(1)
    .maybeSingle();

  const organizationName = (
    membership as { organizations?: { name?: string | null } | null } | null
  )?.organizations?.name;

  await sendInviteAcceptedNotification({
    organizationName: organizationName || undefined,
    clientEmail: profile.email,
    clientName: profile.full_name,
  }).catch((notificationError) => {
    console.error("Invite accepted notification error:", notificationError);
  });
}
