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
are saved, they get a welcome text from the Business number, and, only if
they want history and status, a portal invite.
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
Kyle's public business line. Clients may text it: a text that would start a
new **Ticket** becomes a **Held text** until Kyle decides, and a text about a
Ticket already in progress joins it. Calls to it ring Kyle directly. Clients
are never required to use it.
_Avoid_: AI line, Twilio number

**Unmatched text**:
A text to the Business number from a number not saved to any client. It is
not a Ticket: assigning it to a client opens a Ticket from it, and ignoring it
only marks it ignored, so it never becomes one.
_Avoid_: Triage (that means the AI analysis of a new Ticket), lead (until assigned as one)

**Held text**:
A saved client's text to the **Business number** that would start a new
**Ticket** and waits for Kyle's decision: approved (it becomes a Ticket),
answered (Kyle replied, no Ticket), or ignored. A client's held texts waiting
together form one conversation and are settled together.
_Avoid_: Pending text (pending means an unconfirmed **Relay alert** or an
open **Unmatched text**), draft ticket, request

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
A text to Kyle's personal phone announcing a new Ticket, a **Held text**, or
a client message. Kyle's text reply to it goes to the client on the Ticket's
Channel, or by text from the Business number for a Held text.
_Avoid_: Notification (too broad), forward

**Logged ticket**:
A Ticket Kyle creates himself from a text sent to his personal phone. It is
silent: the system never messages the client about it, and Kyle keeps the
conversation on his personal phone. It still appears in the client's history.
_Avoid_: Manual ticket, quick-add (that is the tool, not the thing)
