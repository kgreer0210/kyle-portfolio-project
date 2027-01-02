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

After sign-in, a password change or an accepted invite, the `next` query
parameter may send the user on only to a path on this site. Every caller
checks it with `isSafeInternalPath` in `src/lib/crm.ts`, which parses the
value with `new URL()` against the site origin and accepts it only when the
origin matches. It refuses absolute and protocol-relative URLs, paths that
become protocol-relative once normalized (such as `/.//example.com`), and
any value containing a backslash or a control character. A refused value
falls back to the default page for that flow. An accepted value is used as
given, so its query string and hash are kept.

A profile whose status is `disabled` has no access; `invited` and `active`
profiles keep theirs. The helpers in `src/lib/api-auth.ts` and
`src/lib/auth.ts` treat a disabled user as signed out, so API routes answer
401 and pages redirect to `/login`. `middleware.ts` sends that user to
`/login` and lets the page load, which avoids a redirect loop.
`/api/auth/profile` refuses with 403, and passkey sign-in refuses before it
creates a session, also when the profile can't be read. The sync writes
nothing to a disabled profile. In the database, `is_admin()` and
`is_organization_member()` answer false for a disabled profile
(`20270102192003_disabled_profiles_lose_access.sql`), so every policy that
admits CRM data must go through one of them. The one exception is that a
user can still read their own `profiles` row, which the middleware needs.
No one but an enabled admin can change a profile's status.
A portal invite is refused for a disabled profile and never changes an
existing profile's status (`docs/domain/client-setup.md`).
