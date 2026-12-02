# Tickets live in the CRM, the work lives in Notion

By December 2026 the CRM held 7 Tickets ever, no Projects, and no admin
sign-in since October. Meanwhile Kyle ran all client work from the Notion
"KYGR Solutions HQ" Tasks, Clients, and Projects databases. We split the job.
The CRM Ticket stays the client's record: its messages on every Channel, its
Ticket state, its triage and billing flags, and what the portal may show.
Each new Ticket creates a Notion task linked to the matching Notion Client.
Marking that task Done in Notion is what finishes the Ticket. Nothing else
syncs.

## Considered Options

- **All Notion.** Rejected because Notion can't give clients a safe, scoped
  view of their own history, and it has no place to store message threads or
  send replies.
- **All CRM.** Rejected because this was the existing design, and Kyle had
  already stopped using the admin in favour of Notion.
- **Two-way sync of every field.** Rejected because one status in each
  direction is all the workflow needs, and every extra field could drift
  between the two systems.

## Consequences

- Each organization stores a link to its Notion Client.
- The Ticket states (Open, Waiting on client, Done) line up with Notion's
  To do / Doing / Done.
- A client message on a Done Ticket reopens both the Ticket and the Notion
  task.
