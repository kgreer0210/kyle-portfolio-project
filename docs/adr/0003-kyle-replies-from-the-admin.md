# Kyle replies from the admin

Replying by text from the personal phone (ADR-0002) mixed client threads into
Kyle's own messages. It also turned every client text into a Ticket, and it
needed routing commands (`#12`, `#new`, IGNORE) and a 7-day guard against
spoofed caller IDs. So replies now go out from the admin Inbox. A client's
texts to the Business number land in that client's text conversation. A text
joins the client's Open or Waiting-on-client Ticket if there is one;
otherwise it waits as a Pending text. Kyle answers it with a quick reply,
marks it No reply needed, converts it to a Ticket, or adds it to an existing
Ticket. The personal phone gets Relay alerts only: each one links to the
Ticket or the conversation, and Kyle's texts to the Business number get an
automatic pointer to the Inbox and go to no one. Logged tickets through the
Android share target are unchanged, as is everything else in ADR-0002.

## Considered Options

- **Relay replies from the personal phone (ADR-0002).** We did this and
  dropped it. Replies needed routing syntax, a reply to a stale alert had to
  be refused, and splitting a text into a new Ticket (`#new`) needed its
  own follow-up recovery.
- **Every client text opens a Ticket.** We did this and dropped it. Thanks
  and quick questions became Tickets, each with triage, a Notion task, and
  an automatic acknowledgement the client didn't need. Kyle now decides
  which texts become work.
- **A business-phone app (Quo/OpenPhone).** Still rejected, for the same
  reason as in ADR-0002: the existing Twilio number does the job.

## Consequences

- Clients get no automatic acknowledgement. The texts they can get are the
  welcome text, Kyle's replies, and the Done notice.
- An Inbox quick reply has no email fallback: if the number can't be texted,
  it isn't sent, and Kyle is told why. A reply on a Text Ticket still falls
  back to email.
- Kyle sees each outbound text's delivery status from Twilio and can try a
  failed text again.
- `relay_replies` and the old Relay database functions stay as read-only
  history. Nothing is dropped.
