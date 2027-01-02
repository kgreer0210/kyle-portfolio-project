_Moved from AGENTS.md on Dec 14, 2026. This file is the source of truth for legacy onboarding and client setup._

## Legacy onboarding

There is no client questionnaire, and the Projects feature that replaced it is
retired too (ADR-0002); its tables were dropped by
`20261202120100_retire_projects.sql`. Don't reintroduce project, milestone,
task, request, update, or SOW storage; project work lives in Notion.

- `client_onboardings` and `onboarding_step_responses` are read-only history
  shown at `/admin/clients/[id]/onboarding`; keep `onboardingSteps` and
  `formatFieldValue` in `src/lib/crm.ts` for that page.

## Client setup

Creating a client (`/api/admin/clients`) never sends a portal invite. "Send portal invite" on the client record
(`/api/admin/clients/[organizationId]/invite`) is the only invite path, and it
is optional.

Each client contact can have mobile numbers in `contact_phone_numbers`:
stored in E.164, unique across all clients so a text matches one contact.
Admins manage them; organization members can only read their own
organization's numbers (RLS). The signed-in role has an explicit `select`
grant on `contact_phone_numbers` and `organization_notion_links` (RLS picks
the rows); writes go through the service role. Pages that read them throw on
a failed query instead of showing an empty list Kyle might save over. Normalization and duplicate detection are pure
in `src/lib/contactPhones.ts` (numbers without `+` are read as US/NANP);
`src/lib/contactPhoneStore.ts` checks stored numbers and replaces an
organization's list through the `replace_contact_phones` database function
(service role only): one transaction, serialized per client, so a failed
save changes nothing. It locks every number it saves or removes before
the client's lock, then checks under that lock that no save committed
meanwhile added a number it holds no lock for; if one did it refuses with
40001 and `replaceContactPhones` saves again (up to three tries, then
`NUMBERS_CHANGED_MESSAGE`). Each number has a texting switch (`texting_enabled`,
on by default). The admin form saves the whole list through
`PUT /api/admin/clients/[organizationId]/phones`; validation errors come back
per field (`fieldErrors`) so the form marks the right input.

Admin routes validate params and bodies with zod before any query
(`src/lib/adminRouteInput.ts`: row IDs are UUIDs).

### Revoking portal access

Each client member on the People tab of the client record has a "Revoke
access" button, which asks for confirmation, or a "Restore access" button
once access is revoked. Both call
`PATCH /api/admin/clients/[organizationId]/members/[userId]`, an admin-only
route that writes `profiles.status` with the service role. The route refuses
anyone who isn't a member of that organization, the caller themselves, and
every admin profile, for restoring as well as revoking.

Revoking sets the status to `disabled`, which removes portal, API, passkey
and database access (`docs/domain/auth.md`) and stops client emails to that
address. The status belongs to the person, so it applies to every client
they are a member of. The membership rows stay. Saved mobile numbers and
open Upload links don't depend on the profile and keep working until Kyle
changes them. Existing Supabase sessions aren't ended, because the Supabase
admin API can only end them with the user's own token; they grant no access
while the profile is disabled.

Restoring sets the status back to `active`. A person who has never signed
in goes back to `invited` instead, so their next sign-in link still asks
them to choose a password or passkey. Restoring sends no email.
