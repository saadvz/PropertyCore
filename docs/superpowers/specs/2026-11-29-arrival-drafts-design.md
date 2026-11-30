# Arrival messages: a draft for each stay, ready on time

Date: 2026-11-29. Issue: saadvz/PropertyCore#242 ("Arrival instructions: drafted for each booking, same-day
bookings included"). Builds on #260 (guest messages and house facts), #283 (one house rules list, facts learned
as guests ask), #262 and #285 (a guest code for each stay, calendar stays included) and #250 (the host-alert
clock). Booking software is closed (29 Nov): the host pastes the message into the booking site.

## Why

For every booking, our tester writes the arrival message by hand, same-day bookings included. Everything that
goes in it is already in Property Core: the stay's dates and times (booking emails, the calendar, a late checkout
the host allowed), the house facts in the host's words, the house rules, and, with guest codes on, a private
link to the stay's own code.

## Goals

- Each upcoming stay has an arrival message drafted from the host's saved house facts and house rules, in their
  words, and the stay's own dates and times.
- The host's agent is told when a stay's draft is due: two days before check-in, or at once for a booking made
  later, same-day bookings included.
- The host approves the exact text before it counts as sent, as for a guest reply. The host pastes it into the
  booking site and puts the door code where the placeholder is.

## Not in this version

- Sending anything to a guest. Property Core never messages a guest, and booking software is closed.
- Any model inside Property Core. The draft is put together from the host's own words; the agent shows it, and
  the host can change it.
- Messages to a guest during a repair (#243's soft dependency). The approval path here is where that wording
  can go later.

## Anti-goals

- A draft, a note or the log holds a door code. The draft holds a bracketed placeholder with no digits.
- A draft states anything the host didn't say: no made-up time, no "other" fact sent unasked.
- The agent interviews the host for facts at setup (#16 stands). It asks only when a draft is due and a fact a
  guest needs on arrival has nothing saved.

## Design

### Which stays (`arrivalStays`)

The same list guest codes use (`guestStays`, #262, #285): each booking in the booking-email log that isn't
cancelled, and each calendar stay no booking email covers. Never a block. Each stay keeps the guest-code key
(the confirmation code, or `cal:<check-in>:<checkout>`), so its code and its arrival message name the same stay.
Times are the booking email's, else the host's usual ones, with any late checkout the host allowed.

### The draft (`arrivalDraft`, pure)

In this order: a greeting with the property's nickname; check-in and checkout with their times (a time nobody
gave is left out, and the date alone is said); then one line each for getting in (`check_in`), the door code
placeholder, wifi, parking, trash and before you leave (`checkout`); the house rules, one per line; nearby
(`area`); a sign-off. Only saved facts go in. "Other" facts answer guests' questions and aren't sent unasked.

The door code line is a placeholder:

- With the account's guest codes on and the host's choice automatic, or ask with their yes for that stay:
  `[paste the door code from your private link]`. The link is the one the host got when the code went on the lock.
- Otherwise: `[add the guest's door code]`. If the guest doesn't need a code, the host takes the line out.

### When it's due, and the note

A stay's draft is due from two days before check-in until 12 hours after it. A booking that lands inside two
days (a same-day booking included) is due at once, on the clock's next pass (every 5 minutes). Past 12 hours
after check-in the guest is in, and nothing is told.

A new host-alert kind, `arrival`, on the #250 clock, routed like the others (the account's Alerts routine, or
the Property Core bot on a team). Each stay is told once. It's told again only if its dates or the times the
draft states change before check-in. A stay the host writes themselves, or whose approved message still fits,
is not told. Each note is recorded as `arrival-told` in `guest-messages.jsonl`, so a restart tells nothing twice.

The note holds no draft (a wifi password can hold digits) and names the stay by weekday and date ("the stay from
Saturday, Dec 12 to Monday, Dec 14"), because the alert guard joins digits split by a dash and would read
"12–14 Dec" as a code:

> The arrival message for the stay from Saturday, Dec 12 to Monday, Dec 14 is ready. They check in Saturday,
> Dec 12 at 4:00 PM. Call get_arrival_drafts, show the host this stay's draft, and ask whether it's good to send.

Within a day of check-in it adds "so it's worth sending soon", and a change says "The booking for … changed, so
the arrival message needs new dates or times."

### The tools

- `get_arrival_drafts` (`stay?`): every stay whose draft is due within 14 days, or the one stay asked for, each
  with its status (`not-due-yet`, `ready`, `approved`, `changed-since-approved`, `host-writing`), the draft, where
  the code comes from, and the arrival topics with nothing saved. Its `next` tells the agent to ask the host
  about those topics (skippable) before showing the draft and, on their okay, keep each answer with
  `save_guest_facts`, so every later draft has it.
- `save_arrival_message` (`stay`, `text`, `confirmation?`, `skip?`): a preview and a code, then the host's yes with
  the code records `arrival-approved` with the exact text. The code is bound to the stay and the text and expires
  in 10 minutes. A message that looks like it holds a door code is refused. `skip` records that the host writes
  this stay's message themselves.

The approval is an owner row in the hours log, as an approved guest reply is.

### The switch

A new account switch on `/admin`, **Arrival drafts** (`arrival-drafts`), off by default, apart from Guest
messages: the tools, the instruction on connect and the clock's notes need it.

## Testing

All with made-up stays, made-up confirmation codes and no door code. `test/arrivalDrafts.test.ts` steps a fake
clock every five minutes through December: calendar stays, booking emails with their own times, a cancellation,
a block, a change the morning before check-in, a late checkout after check-in, a same-day booking at 1:07 PM and a
booking at 9 PM for that night. `test/arrivalDraftsHosted.test.ts` runs it on the shared service with the switch
off and on.

## Builder's calls

1. Two days before check-in is when the draft is due. A constant, `ARRIVAL_LEAD_MS`.
2. 12 hours after check-in is the latest a draft is told, so a late same-day booking is covered and switching
   the feature on doesn't tell about guests already in.
3. When a fact guests need on arrival (getting in, wifi, parking, checkout) has nothing saved, the agent asks the
   host when the draft is due. That's one question at a real need, not the setup interview #16 removed.
4. "Other" facts stay out of the arrival message.
5. Its own switch, not Guest messages', so it can be turned on alone.
6. A change after check-in doesn't tell again: a late checkout is news for the cleaner, not the arrival message.
