_Added Dec 18, 2026; ACH authorizations added Dec 20, 2026. This file is the source of truth for ACH authorizations, Bank documents and Upload links._

## ACH authorizations, Bank documents and Upload links

To debit a client through Robins Financial Credit Union, Kyle needs two
files for each of their bank accounts: the **Signed form**, signed outside
the site, and a voided check or direct deposit form (the **Bank
document**). An **ACH authorization** keeps the two together. Terms are in
`GLOSSARY.md`.

Robins requires each authorization to be kept for two years past its
revocation, and banking information sent over an unsecured network to be
encrypted. Files travel over HTTPS (TLS 1.2+) straight to a private Supabase
Storage bucket; Supabase encrypts stored data at rest (AES-256).

### Rules to preserve

- Below, "file" means a Signed form or a Bank document; every rule covers
  both. They share the `bank_documents` table (`kind`).
- Bank documents live only in the private `bank-documents` bucket (10 MB,
  PDF/JPG/PNG), never in `ticket-attachments` (which organization members can
  read). The bucket has no storage policies: only the server (service role)
  reads or writes it. Clients never see a Bank document, even their own.
- Never store or log an account or routing number. The client's own file
  name is never kept (it may hold one); downloads are named by the site, e.g.
  "Acme – bank document – 2026-12-18.pdf". There is no note field.
- Never log an Upload link's secret. The database keeps only its SHA-256
  hash (`bank_upload_links.token_hash`, which the signed-in role can't
  select). The secret rides in the URL fragment (`/bank-upload#<secret>`),
  which never reaches the server, Vercel logs or Sentry, and goes to
  `/api/bank-upload/*` in request bodies. The page is noindex, has no
  referrer, no GA (`ANALYTICS_EXCLUDED_PREFIXES`) and no marketing chrome or
  chat widget (`AppShell`).
- There is no automatic deletion: Robins requires two years past each
  ACH authorization's Revocation date. Kyle records that one date for both
  files; the admin shows "Keep both files until" (two years later; a Feb 29
  revocation keeps until Mar 1). Kyle may delete a file at any time: inside
  the window, or while the ACH authorization is active, the confirmation
  warns "Robins requires keeping this until …" and asks again. Deleting
  removes the file for good and keeps the row (`deleted_at`) as the
  retention record. A client who has had an ACH authorization, even a
  removed one, can't be deleted (`on delete restrict`).
- Any admin can open Bank documents (same as the rest of the CRM).

### ACH authorizations

Kyle starts one per bank account on the client record's **Bank documents**
tab (`/admin/clients/[organizationId]?tab=bank-documents`). It has two slots,
Signed form and Bank document, filled in either order, and is complete only
while both hold a file.

- Kyle uploads the Signed form. The Bank document comes from the client's
  Upload link, made inside the ACH authorization, or from Kyle's own upload,
  which cancels that link.
- A slot holds one file (`bank_documents_one_kept_per_slot`). To replace a
  wrong one, Kyle deletes it and adds the right one; the deletion stays
  listed. A filled slot takes no link and no upload.
- One started by mistake can be removed only while it has never held a file,
  even a deleted one (`ach_remove_authorization`). Removing cancels its link.
- A client who switches banks gets a second one, which may be active at the
  same time as the first.
- Overview lists every client's active, unrevoked ones that are missing a
  file (`listIncompleteAuthorizations`), linking to the tab.
- Files from before ACH authorizations existed: the migration gave each kept
  Bank document, and each Upload link still open, its own. A Bank document
  already deleted has none and isn't shown.

If they can't be loaded, the tab and Overview say so rather than show none.

### Upload links

Kyle makes one inside an ACH authorization. The full URL is shown
once, with Copy; Kyle sends it himself (the site never texts or emails it).
A link works for one file, for 7 days, until Kyle cancels it. A client has
at most one open link: making a new one cancels the unused one
(`bank_upload_links_one_open_per_client`). Used, expired, cancelled and
unknown links all show the same "This link no longer works" page. A
network or server error shows "We couldn't check your link" with Try
again instead, and opening another link in the same tab re-checks it.

The upload page greets the client's primary contact by first name
(`organizations.primary_contact_name`; "Hi there" when blank).

### Upload flow

`src/lib/bankDocuments/service.ts` holds the logic, over ports (store, file
storage, alerts, clock); routes are thin. Vercel caps function request bodies
at 4.5 MB, so the file never passes through Vercel:

1. `POST /api/bank-upload/open` — open (with first name) or closed.
2. `POST /api/bank-upload/start` — Turnstile (action `bank_upload`) and the
   rate limit, then a single-use Supabase signed upload URL (no upsert) for
   the attempt's own path, `staging/<link_id>/<random>`, recorded as the
   link's `upload_path`. If a file already arrived on the latest slot, it
   finishes that instead.
3. The browser uploads straight to the bucket (`uploadToSignedUrl`).
4. `POST /api/bank-upload/finish` — reads the latest attempt back, checks
   its first bytes really are PDF/JPG/PNG (anything else is removed, only
   that attempt's file, and the link stays open), copies it to that
   attempt's kept path `<organization_id>/<link_id>/<random>`, where no
   upload slot ever points (so an outstanding slot can't replace or restore
   a deleted document), records the Bank document and closes the link in
   one transaction (`bank_complete_upload`, under the link's row lock, and
   only while that attempt is the link's latest `upload_path`, so two
   overlapping attempts can't mix one file's bytes with the other's type),
   then sends Kyle's Relay alert. Safe to repeat. An upload started before
   expiry may finish within its two hours.

Cancelling or replacing a link removes any unfinished file it left. A
signed slot can't be revoked and keeps accepting a file for two hours, so a
file can land after its link closed: `finish` on a closed link removes it,
and a daily cron (`/api/cron/bank-upload-sweep`, `CRON_SECRET`, in
`vercel.json`) removes what any cancelled or expired link left once its last
slot ran out (`bank_upload_links.swept_at`). Each listed link is claimed
under its row lock (`bank_claim_upload_sweep`), which re-checks it and
marks it swept, so a finish committing at the same moment is either seen
(the document is kept) or refused. For a used link the sweep removes only
the staging files and refused copies, never the kept document. A client
with any Upload link can't be deleted (`on delete restrict`), so the sweep
always finds them. The browser uploads the file's
raw bytes with the declared type, so the client's own file name never
leaves their device. All
three routes share a per-IP rate limit (`bank-upload`, keyed by
`RATE_LIMIT_SECRET`); missing Turnstile configuration bypasses it with a
diagnostic log, like the chat.

### Kyle's own uploads

Same checks, bucket and paths, without Turnstile (the routes require the
admin): `POST …/files` records the attempt in `bank_admin_uploads` and
returns a signed slot at `staging/<upload_id>/<random>`; the browser uploads
straight to the bucket; `…/finish` checks the first bytes, copies the file to
`<organization_id>/<upload_id>/<random>` and records it
(`bank_complete_admin_upload`). If the client's file landed first, Kyle's is
dropped. The browser sends only the type and size, never the file's name. No
Relay alert. The daily sweep removes what an unfinished one left after two
hours.

### Relay alert

`[Acme] Bank document received` plus the link to the client's Bank documents
tab (`formatBankDocumentAlert`), logged in `relay_alerts.bank_document_id`.
Never the file or anything from it. Sent through the desk
(`alertBankDocumentReceived`), so it follows `SMS_GATEWAY_MODE` and Kyle's
opt-out like every other alert. When it can't be texted, including while
the gateway is disabled, it is emailed to Kyle with the same content, or
posted to Discord without the client's name (see "When a Relay alert can't
be texted" in `docs/domain/texting.md`).

The desk sends each document's alert at most once and retries a failed one
from `/api/cron/notion-sync`, up to 5 attempts within 7 days. The
document's `alerted_at` stays null until the alert goes out or may have.
The next finish on that link, or the daily sweep for documents received in
the last 8 days, asks the desk again: that starts an alert that never
started and otherwise only records how it stands. Cleanup after recording
never blocks the alert.

### Admin routes

- `POST /api/admin/clients/[organizationId]/ach-authorizations` — start one.
- `PATCH /api/admin/ach-authorizations/[authorizationId]` — set or clear the
  Revocation date (not in the future). `DELETE` removes one that never held
  a file.
- `POST`/`DELETE /api/admin/ach-authorizations/[authorizationId]/upload-link` —
  make (URL in this response only) or cancel the link.
- `POST /api/admin/ach-authorizations/[authorizationId]/files`, then
  `POST /api/admin/bank-uploads/[uploadId]/finish` — Kyle's own upload.
- `DELETE /api/admin/bank-documents/[documentId]` — delete the file, keep
  the row.
- `GET /api/admin/bank-documents/[documentId]/download` — a 303 to a
  60-second signed download.

Each checks the admin itself (`requireApiAdminUser`) and validates IDs
before any query.

### Tests

- `src/lib/bankDocuments/__tests__/` — rules and the service (in-memory
  fakes in `testing.ts`).
- `src/lib/ticketDesk/__tests__/bankDocumentAlert.test.ts` — the alert.
- `supabase/tests/bank_documents.test.sql` (run by
  `run-ticket-desk-tests.sh`) — bucket, grants, RLS, the functions, and a
  two-connection race on finishing.
- `src/components/crm/__tests__/BankDocumentsPanel.test.tsx` — the tab and
  Overview's list.
- `e2e/bank-upload-layout.spec.ts` — the page in Chromium and WebKit
  (`npm run test:layout` after a build).
- `e2e/ach-authorizations.spec.ts` — the whole flow as a signed-in admin, in
  Chromium and WebKit. It needs a local Supabase with the migrations applied
  (`supabase start` in a scratch folder holding a copy of
  `supabase/migrations`) and a build made with that stack's
  `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and
  `SUPABASE_SERVICE_ROLE_KEY`; otherwise it is skipped.
