import type { ProfileStatus } from "@/types/crm";

/** Shown to a signed-in user, or a passkey holder, whose profile is disabled. */
export const DISABLED_PROFILE_MESSAGE = "This account has been disabled.";

/** Only `disabled` removes access; `invited` and `active` profiles keep it. */
export function isProfileDisabled(
  profile: { status?: ProfileStatus | null } | null | undefined,
): boolean {
  return profile?.status === "disabled";
}
