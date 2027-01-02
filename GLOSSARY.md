# KYGR Solutions

The public marketing site and visitor-facing language for KYGR Solutions, Kyle
Greer's one-person software and automation practice.

## Visitor actions

**Consult call**:
A free 30-minute call a visitor books directly on Kyle's calendar.
_Avoid_: Tech audit, free consult, discovery call

**Message**:
A written enquiry a visitor sends through the contact form.
_Avoid_: Email (when meaning the form), consult request

**Lead**:
A visitor who has sent a Message. Clicking to book a Consult call, call,
email, or open the contact form to write a Message shows intent but is not,
by itself, a Lead.
_Avoid_: Conversion (for clicks), prospect

**Intent click**:
A click on a Consult call, phone, email, or "Send me a message" link. It is
counted separately from Leads and never counts as one.
_Avoid_: Conversion, lead (for a click)

## Social proof

**Google review**:
A review a client left on the KYGR Solutions Google Business Profile, shown on
the site verbatim (optionally as an excerpt of their own words).
_Avoid_: Testimonial (when the source is Google), quote

## Client work

**Client setup**:
Getting a new client able to reach Kyle: their contacts and mobile numbers
are saved, each number with recorded **SMS consent** gets a welcome text
from the Business number, and, only if they want history and status, they
get a portal invite.
_Avoid_: Onboarding (that word now means only the retired questionnaire)

**Ticket**:
One piece of work a client asked for, whatever Channel it arrived through.
Its to-do lives as a Notion task; the Ticket is the client's record of it.
_Avoid_: Request, issue

**Channel**:
How a Ticket or a reply arrived: Text (to the business number), Portal,
Email, or Logged. A text to Kyle's personal phone is not a Channel until Kyle
logs it, which makes a Logged ticket.
_Avoid_: Source

**Business number**:
Kyle's public business line. Clients may text it, and those texts land in
the client's text conversation in the **Inbox**; calls to it ring Kyle
directly. Clients are never required to use it.
_Avoid_: AI line, Twilio number

**Unmatched text**:
A text to the Business number from a number not saved to any client. It is
not a Ticket: assigning it to a client saves the number and moves it into that
client's conversation as a **Pending text**, and ignoring it only marks it
ignored.
_Avoid_: Triage (that means the AI analysis of a new Ticket), lead (until assigned as one)

**SMS consent**:
A number's choice to get texts from the Business number: opted in through the
/sms form or START, or opted out with STOP. Every choice is one row in the
consent and opt-out record. Only STOP and START decide whether a number is
opted out (the latest wins); a form opt-in never clears a STOP. HELP is not a
choice.
_Avoid_: Subscription, opt-out list

**Ticket state**:
Open, Waiting on client, or Done. Done means Kyle finished the work, and the
client gets one Done notice (a text for a Text Ticket); a new client message
on a Done Ticket reopens it.
_Avoid_: Resolved, closed, in progress

**Relay alert**:
A text to Kyle's personal phone announcing a new Ticket, a client message,
an **Unmatched text**, or a **Bank document** that arrived, with a link to
it in the admin (never the document itself). It is one-way: Kyle
replies from the admin, never by texting back.
_Avoid_: Notification (too broad), forward

**Inbox**:
The admin's list of clients who have texted the Business number, each with
one text conversation: every text from and to that client, whatever Ticket
it belongs to. Kyle answers texts there, or on the Ticket a text joined
(any Ticket but a **Logged ticket**).
_Avoid_: Messages, SMS log

**Pending text**:
A client's text to the Business number that joined no Ticket: the client
had no Open or Waiting-on-client Ticket other than **Logged tickets**, or it
was an **Unmatched text** Kyle assigned to them. It waits in the **Inbox** until Kyle answers it, marks
it No reply needed, or uses **Convert** or Add to Ticket.
_Avoid_: New ticket, unread text

**Pending group**:
A client's Pending texts that arrived together, from the first one until
Kyle acts on them. **Convert** or Add to Ticket handles the whole group. A
reply or No reply needed handles the texts Kyle's page showed; any that
arrived after it loaded stay pending in the same group. Once none is
pending, the client's next text starts a new group.
_Avoid_: Thread, batch

**Convert**:
Turning a **Pending group** into a new Text Ticket from the **Inbox**. It
is the only way a text to the Business number opens a Ticket.
_Avoid_: Promote, escalate, split

**Logged ticket**:
A Ticket Kyle creates himself from a text sent to his personal phone. It is
silent: the system never messages the client about it, and Kyle keeps the
conversation on his personal phone. It still appears in the client's history.
A text to the Business number never joins one on its own; if Kyle adds one,
he answers it in the **Inbox**.
_Avoid_: Manual ticket, quick-add (that is the tool, not the thing)

## Payments

**ACH authorization**:
A client's agreement letting Kyle debit one bank account, and the record
that keeps its two files together: the **Signed form** and the **Bank
document** for that account. It is complete only when both are there; either
can arrive first. A client who switches banks gets a new ACH authorization.
_Avoid_: Request, packet, ACH form

**Signed form**:
The ACH debit authorization form a client signed outside the site, which
Kyle adds to their **ACH authorization** himself.
_Avoid_: Agreement, contract, ACH form

**Bank document**:
A voided check or direct deposit form a client sends Kyle to show which bank
account an **ACH authorization** covers.
_Avoid_: ACH form, authorization (that is the signed agreement), voided check
(when the file could be either kind)

**Revocation date**:
The day an **ACH authorization** was revoked, which Kyle records once for
both of its files. The credit union requires them to be kept for two years
after this date; until it is set, the authorization is active and has no end
date for keeping them. A client who switches banks has one revoked ACH
authorization and one active one.
_Avoid_: Expiry, deletion date

**Upload link**:
A private link Kyle makes for one **ACH authorization** so the client can
send its **Bank document** without signing in. It works once: it closes
after a file arrives, after 7 days, or when Kyle cancels it, makes the
client another, or adds the Bank document himself.
_Avoid_: Portal link, invite, upload token (the secret inside the link)
