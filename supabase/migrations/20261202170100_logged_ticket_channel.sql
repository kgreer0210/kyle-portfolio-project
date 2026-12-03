-- Logged tickets (#167): a Ticket Kyle creates himself from a text a client
-- sent to his personal phone (GLOSSARY.md, "Logged ticket").
--
-- 1. A new Channel value, 'logged'. Logged tickets are silent; the desk
--    never messages the client about them (src/lib/ticketDesk/rules.ts).
-- 2. tickets.created_by becomes nullable: Text, Logged and Unmatched-assigned
--    Tickets have no client author. Portal Tickets still set it. The
--    foreign key and its on-delete behaviour are unchanged. #169's
--    20261202150000_inbound_texts.sql makes the same change; dropping
--    NOT NULL again is a no-op, so this is safe to run after it.
--
-- RLS is unchanged. The member insert policy still requires
-- created_by = auth.uid(), so clients can't create author-less Tickets;
-- only the service role (the desk) can.

alter type public.ticket_channel add value if not exists 'logged';

alter table public.tickets alter column created_by drop not null;
