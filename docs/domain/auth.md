_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for authentication and passkeys._

## Authentication and passkeys

Supabase Auth supplies sessions and role profiles. WebAuthn routes live under
`src/app/api/auth/passkey/`; registration and management are exposed in portal
and admin security settings. Keep the Supabase Secret Key server-only. Do not
log secrets, challenges, magic links, or full authentication assertions.

`syncAuthenticatedProfile` (`src/lib/profile-sync.ts`) loads the signed-in
user's `profiles` row on every authenticated request. A failed read throws,
so the request is refused and nothing is written. Only a read that succeeds
and finds no row creates a profile, and it does so with a plain insert that
never overwrites an existing one. The configured admin emails decide the role
at that point only. For an existing profile, the sync writes just the fields
that changed (email, name, and the move from `invited` to `active`) and
never rewrites the role. The activation applies only while the row is still
`invited`, so a status changed meanwhile is kept and one request sends the
invite-accepted notification. When a concurrent request gets there first,
the sync reads the row again and continues from what is stored.
