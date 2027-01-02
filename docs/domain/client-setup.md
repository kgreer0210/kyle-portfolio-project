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

Notes entered during Client setup are saved in `organization_notes`, which
only admins can read (RLS) and only the service role writes. Kyle reads,
adds, and deletes them on the client record's Notes tab. They follow the
same 5000-character limit as notes added there. If the note can't be saved,
the route removes the client it just created and returns an error, so the
form keeps the note and a retry makes no duplicate. Organization members can
read their `organizations` row, so `organizations.notes` is retired and
always null: `20270102192000_move_organization_notes.sql` moved existing
values into `organization_notes`, and its trigger moves any later write
there. The column stays only so the previously deployed app keeps working.
Moved notes are attributed to an admin, or have no author when no admin
profile exists. That migration must be applied before deploying the code
that stopped reading `organizations.notes`. Deploying the code first hides
existing notes from the admin client page until the migration runs.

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
