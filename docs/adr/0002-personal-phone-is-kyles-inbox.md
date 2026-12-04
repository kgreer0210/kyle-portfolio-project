# Kyle's personal phone is the inbox

> **Partly superseded by [ADR-0003](0003-kyle-replies-from-the-admin.md).**
> Replies by text from the personal phone (Relay replies) and "every
> Business-number text becomes a Ticket" are replaced: Kyle replies from the
> admin Inbox, and the personal phone gets Relay alerts only. Logged tickets,
> the retired Retell agent and Projects feature, and the rest of the
> Consequences below still stand.

Clients text Kyle instead of using the portal, and Kyle doesn't open the
admin. So the system goes to the text messages instead of asking either side
to change. Clients may text the Business number, and those texts become
Tickets. Every Ticket event reaches Kyle as a Relay alert on his personal
phone. Kyle's text reply goes back to the client on the Ticket's Channel. It
is accepted only if it answers a Relay alert sent in the last 7 days, which
guards against caller-ID spoofing. Texts clients send to Kyle's personal phone
become silent Logged tickets: Kyle logs them through an Android share target,
and they never message the client.

## Considered Options

- **Business-phone app (Quo/OpenPhone).** Rejected because the existing
  Twilio number can do the job, and this way replies stay in the same place
  as every other text Kyle gets.
- **Replying from the admin.** Kept as a fallback, along with email replies.
  It isn't the main path because Kyle doesn't open the admin.
- **Requiring the portal or the Business number.** Rejected because forcing
  clients onto a new path had already failed.

## Consequences

- The Retell voice agent is retired, and calls to the Business number ring
  Kyle directly.
- The site's Projects feature (milestones, tasks, client requests, updates,
  SOW-to-project) is removed. It had no production rows, and Notion Projects
  does its job.
- Waiting nudges, auto-resolve, and most status emails go away. Clients get
  replies and a single "Done" notice.
- Texting can't go live until the Twilio number's A2P 10DLC registration is
  approved.
