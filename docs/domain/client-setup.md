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

### Portal invites

`inviteClientToOrganization` (`src/lib/crm-invites.ts`) invites the primary
contact saved on the client record. Before anything is sent, it looks for a
profile with that email, ignoring case, and reads that profile's memberships.
When no profile stores that email, it looks for the profile of the account
that signs in with it (`find_invite_profile_ids`), so a profile whose stored
email is out of date is checked before sending too. A failed read stops the
invite.

An address that belongs only to a different client is refused with an error
naming that client, because the portal shows a person just their oldest
membership (`getPrimaryOrganizationMembership`). People who already belong to
several clients keep every membership and sign in as before, and an invite
can still be resent for any client they already belong to. A disabled
profile is always refused, and the error points to "Restore access" on the
People tab. When the disabled person is this client's contact, the client
record shows that pointer in place of the invite button.

Every new membership is saved through the `save_invite_membership` database
function (`20270102192006_atomic_invite_membership.sql`, service role only,
like `find_invite_profile_ids`). It checks again and inserts in one
transaction, one invite per person at a time, so two overlapping invites
can't add the same person to two clients. There is no unique constraint on
`organization_members.user_id`, because existing people with several
memberships keep them. Apply that migration before deploying this code;
without it, invites that need either function fail and send nothing.

An invite never changes an existing profile or membership, so an active
profile stays active. A new profile starts as `invited`. For an existing
profile, or a confirmed account without one, the membership is saved before
the email goes out. Supabase sends
its own invite email while the account is unconfirmed; a confirmed account
gets a one-time sign-in link through Resend. When that email fails, or
Resend isn't configured, the admin sees the failure and the membership
stays, so trying again resends it.

A brand-new address (or an unconfirmed account with no profile) is the one
exception to saving first.
`inviteUserByEmail` creates the account and sends the email in a single
step, and a membership needs that account to exist, so the profile and
membership are saved right after. Keeping that step leaves first invites on
Supabase's invite email and creates no account when the send fails. If the
save fails after the email went out, the admin is told and can try again.
If another invite added the same new person to a different client in the
meantime, or their access was revoked, this client gets no membership and
the error says that the email was sent but the person wasn't added.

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
