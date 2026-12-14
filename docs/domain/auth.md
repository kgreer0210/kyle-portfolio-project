_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for authentication and passkeys._

## Authentication and passkeys

Supabase Auth supplies sessions and role profiles. WebAuthn routes live under
`src/app/api/auth/passkey/`; registration and management are exposed in portal
and admin security settings. Keep the Supabase Secret Key server-only. Do not
log secrets, challenges, magic links, or full authentication assertions.
