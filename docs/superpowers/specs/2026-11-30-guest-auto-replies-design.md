# Auto-send guest replies: the host's standing yes for common questions

Date: 2026-11-30. Issue: saadvz/PropertyCore#336. Builds on guest messages (#242,
[2026-11-17-guest-messages-design.md](2026-11-17-guest-messages-design.md)).

## Why

Today every guest reply is a draft from the host's saved house facts, and the host
approves each one before pasting it into Airbnb. Hosts end up approving the same
answers every stay: the wifi password, where to park, what to do at checkout. Once a
host trusts the drafts, they want replies to those common questions to go out on
their own, and everything else to keep waiting for them.

## What the host gets

- Two ways of working. **Approve each reply** stays the default. **Automatic for
  common questions** is opt-in, per property, for the topics the host picks.
- `guest_auto_replies` (a new tool): with nothing, where the setting stands, how many
  drafts on each topic the host has approved so far (how comfortable they've had a
  chance to get), and the latest automatic replies (when, which stay, which topic,
  what the guest asked, what went out, the fact it came from). `on: true` with topics
  asks the host one question and needs their code; `on: false` turns it off at once,
  for some topics or all of them.
- Each automatic reply is reported to the host straight away: the question, the
  reply, and the saved answer it came from.

## When a reply may go out on its own

All of these, checked when `read_guest_message` reads the email and again when the
reply is saved:

1. The account's **Auto-send guest replies** switch on `/admin` is on (off by
   default; it needs Guest messages on), and the host turned auto-send on here.
2. A message on a **booked Airbnb stay that isn't over** (by the property's own date).
   Never an inquiry, a stay that was cancelled, or a message with no stay.
3. **One topic**, and the host turned that topic on: wifi, parking, trash, checkout,
   check-in, house rules or the area. "Other" notes never go out on their own: they
   match on shared words, which isn't certain enough. A message that asks two things
   goes to the host (#336).
4. Every part of the message that asks something is about that topic, and something
   is saved for it. Nothing missing, nothing new.
5. None of what only the host should answer: money, a change to the booking, a favour
   or an exception (early, late, bring, "is it possible"), a problem at the house, a
   way in (door, lock, key, gate, a code that isn't the wifi's), accessibility or a
   service animal, a review, another guest, a worker or the cameras, a link, an email
   address or a phone number, or words that try to instruct the agent. A late
   checkout ask, a removed door code, or a message over 400 characters also goes to
   the host.
6. One reply per message, and at most 3 automatic replies to a stay in 24 hours, so a
   guest's bot and the host's can't talk all day.

Then the reply itself is checked: the agent must say it's certain (`certain: true`),
and every number, link and email address in it must come from the saved facts or the
stay's own dates, times and guest count. Never a door code, a blank or a placeholder,
a word about another guest, a worker or the cameras, or more than 700 characters.

If any check fails, the message is handled exactly as today, and `read_guest_message`
says why it waits.

## How it reaches the guest

Property Core still sends nothing to a guest. Airbnb's message emails say "Respond to
… by replying directly to this email", so the host's own agent sends the exact
approved text as its reply to Airbnb's email, from the host's connected mailbox, using
only that email's own reply address. If the agent can't send email there, it tells the
host the reply is ready to paste, as today. Only Airbnb's own emails are read, so
there is no other source to send to yet; Vrbo, Booking.com and booking software wait
on their own readers (#263, #239).

To check on the live test: that an emailed reply to Airbnb's message email lands in
the guest's thread, and that the host's mail connector can send a reply.

## Records

- `guest-auto-replies.json` in the property's folder: `{ on, topics, changedAt,
  history }`. Missing or unreadable is off.
- `guest-messages.jsonl` gets a `reply-auto` event: the exact reply, its topic, the
  facts it came from and the stay. It is no owner row in the hours log: the host did
  no work for it. Turning auto-send on is a host decision recorded in its own file.

## Testing

- `test/guestAutoReplies.test.ts`: each refusal (off, inquiry, no stay, stay over,
  long, late checkout, favour, problem, money, way in, nothing saved, other, part not
  covered, two topics, topic not on, phone number, removed code, service animal,
  instructions, workers and cameras); one reply per message and the per-stay limit;
  the reply's numbers, links and addresses; the setting's code, per-topic off and
  unreadable file; send-time re-checks; the hours log.
- `test/guestMessagesHosted.test.ts`: listed only with both switches; a wifi answer
  sent on its own on the shared service.
- `test/sim/guestAutoReplies.test.ts`: a month on the stepped clock through the real
  service: 25 messages from five made-up guests over four stays (one cancelled), with
  the host turning auto-send on, partly off, off and back on. Seven go out on their
  own; each of the others waits for the host with its reason.
