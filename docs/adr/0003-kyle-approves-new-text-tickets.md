# Kyle approves new Text Tickets

Some clients text the Business number just to say thanks or to confirm they
got a message. In early December 2026, two clients replied "got it"
to an announcement text, and each reply opened a Ticket, sent the client "I'll
follow up shortly," and created a Notion task. So a client text that would
open a new Ticket is now a Held text. It waits for Kyle, and he settles it
from his phone. `#ok` makes it a Ticket, a plain reply answers the client
with no Ticket, and IGNORE dismisses it. The admin is the fallback, as in
ADR-0002. A text that joins a Ticket active in the last 3 days isn't held,
because it's part of a conversation Kyle is already having.

## Considered Options

- **Every text opens or joins a Ticket (the old rule).** Dropped because
  thank-you texts became Tickets, client acknowledgements, and Notion tasks.
- **Hold every client text, joins included.** Rejected because it would
  block replies in conversations Kyle is already having.
- **A held text becomes a Ticket automatically after a set time.** Rejected
  because the noise would come back a day later. Held texts never expire.
  After the 7-day Relay window closes, the admin list settles them.
- **Let AI triage decide.** Rejected because a wrong guess either loses a
  request or sends a client a reply Kyle never saw.

## Consequences

- A client no longer gets an instant reply. The acknowledgement goes out
  when Kyle approves, and only then are triage and the Notion task run.
- Each held conversation has its own number (`H7`), so `#ok H7` works even
  when an unconfirmed Relay alert blocks plain replies.
- Settling is final. An answered or ignored conversation never becomes a
  Ticket, and IGNORE doesn't undo an approval or an answer. The client's
  next text starts a new held conversation, unless an approval's Ticket is
  still active, in which case it joins that Ticket.
- Held texts and Kyle's answers are admin-only. Clients see them only after
  approval, as the new Ticket's messages.
