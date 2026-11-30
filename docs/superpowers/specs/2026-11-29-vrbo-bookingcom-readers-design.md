# Vrbo and Booking.com email readers: what real emails look like, and what we built

Date: 2026-11-29. Issue: saadvz/PropertyCore#263. Builds on
[the booking platforms design](2026-11-20-booking-platforms-design.md), which
put Vrbo and Booking.com on the Other path (every booking waits for the host's
yes) "until real samples exist".

Saad's direction on 29 Nov: don't wait for a guest to book. Find real-format
emails in public sources, and write made-up fixtures in that format. If public
samples aren't enough, say exactly which email is missing so Saad can decide on
a test account.

## Research: where each format came from

Every fixture in `test/fixtures/vrbo-emails/` and
`test/fixtures/booking-com-emails/` is made up. Only the layout comes from the
sources below. No name, phone, email, address or code from a source is in the
repo.

### Vrbo

| What | Found | Source |
| --- | --- | --- |
| **Instant booking, confirmed** (the host's copy) | Subject `Instant Booking from <guest>: Jun 16 through 26 - Vrbo #1400235`. Body: `Your booking is confirmed`, then a table: `Property #1400235`, `Reservation ID HA-7RTFPY`, `Dates Jun 16-26, 2019, 10 nights`, `Guests 2 adults, 0 children`, `Traveler name`, `Traveler phone`. Below it: "Thank you for using Vrbo to book property 1400235 for arrival on Jun 16, 2019 and departure on Jun 26, 2019." Then payment lines. **No check-in or checkout time.** | A host's own Gmail printout of the email, published as a PDF on a public site (2019). |
| The same email as plain text | Labels end with a colon and the value is on the next, indented line: `Dates:` / `   Dec 12 - Dec 15, 2020`, `Guests:`, `Traveler Name:`, `Traveler Phone:`. | `polandj/ShortTermRentalAutomator`, `vrbo_mail.gs` (2020), a public Apps Script that parses these emails with `/Dates:[\r\n]+[ ]+(\w+) (\d+)[ ]?-[ ]?(\w+) (\d+),[ ]?(\d{4})/`. |
| Sender | `sender@messages.homeaway.com` with subject `Instant Booking from` (2019 to 2026). Since then also `no-reply@vrbo.com`. | Book It Fast's mail-in guide (Mar 2026) gives the first; Staykey's import guide (Oct 2026) gives `no-reply@vrbo.com` "for instant bookings, accepted requests, changes, and cancellations". |
| **⚠️ Guest inquiries come from the same address** | `From: <guest's name> <sender@messages.homeaway.com>`, `Subject: Inquiry from <guest>: Sep 18 through 25 - VRBO.com #123456`. Replies after that: `Re: Inquiry for VRBO Property 123456 - Sep 18, 2014 - Sep 25, 2014` from a per-guest `…@messages.homeaway.com` address. | A HomeAway community post (2014), quoting the headers. |
| Booking request accepted, change, cancellation | **Not found.** Hosts and tools mention them (Staykey forwards them), but no public copy shows the subject or layout. | n/a |
| Guest message on a booking (not an inquiry) | **Not found** beyond the per-guest reply address. | n/a |

The 2014 finding matters most: **the pre-filled Vrbo sender also carries text a
guest wrote.** The From address can't tell a booking from an inquiry. Only the
subject's fixed start can.

### Booking.com

| What | Found | Source |
| --- | --- | --- |
| **New booking** (the property's copy) | From `noreply@booking.com`. Subject `Booking.com - New booking! (3007400341, Sunday, August 2, 2020)`, sent 1 Aug 2020, so the date is the **arrival** day. Body: a security line ("make sure your URL reads https://admin.booking.com"), the property's name, `Booking confirmation — 3007400341`, "You just received a new booking from a Booking.com guest.", and a link to the booking in the extranet. **No checkout, no times and no guest count.** | A public archive of bulk emails (to-email.com) holding one real copy, with its headers. |
| What hosts' tools do with it | Staykey reads Airbnb and Vrbo emails and takes Booking.com only from its calendar feed. | Staykey's "Booking import issues" (Oct 2026). |
| Legitimate senders | Every Booking.com address ends in `@booking.com`: `noreply@booking.com`, `@property.booking.com`, `@guest.booking.com`, `@partners.booking.com` and others. | Booking.com Partner Hub, "Online security awareness: phishing and email spoofing" (updated Aug 2026). |
| **⚠️ Messages come from the same address** | `From: "<hotel's name> through Booking.com" <noreply@booking.com>`, `Subject: You have a new message from <hotel> through Booking.com`, body `Confirmation number:` and `Property's message:` with free text. This is the guest's side; a phishing wave used a hotel's hacked account to send it, so it passed every sender check. | A traveler forum thread (Sep 2023) quoting the email. |
| Modified and cancelled bookings | **Not found.** Earlier research (19 Nov) says each sends an email and a change keeps the same number. | n/a |
| A guest's message, the property's copy | **Not found.** | n/a |

So **Booking.com's sender check proves less than it seems.** Booking.com signs
emails whose text a guest or a hijacked account wrote. A Booking.com email is
trusted only for the parts Booking.com itself writes: the subject's fixed form,
the reservation number and the arrival day.

## What we built

### 1. A Vrbo reader for instant bookings

`src/hub/vrboEmail.ts`, `parseVrboEmail(email, now)`. It reads an email only when
all of these hold:

- **The sender** is `sender@messages.homeaway.com` or `no-reply@vrbo.com`,
  exactly. A display name counts for nothing.
- **The subject starts** with `Instant Booking from`, and ends with
  `: <dates> - Vrbo #<property>`. It's read from the end, because the guest's name
  is in the middle and a guest picks their own name. `Re:`, `Fwd:`,
  `Inquiry from` and anything else are refused.
- **The body says** `Your booking is confirmed` and has a `Reservation ID` of the
  form `HA-` plus 6 letters and digits.
- **The dates agree.** The `Dates` line, and the "arrival on … and departure on
  …" sentence where it's there, give the same stay as the subject. A stay of 1 to
  60 nights.

It gives the reservation ID, the dates, the guest count (adults and children;
infants and pets when listed) and the listing as `Vrbo #<property>`. It gives no
times, because Vrbo's email has none. The host's usual times stay on the
cleaning.

With the account's new **Vrbo reader** switch on (off by default, needs Booking
platforms on), an email it reads goes the way an Airbnb email goes, **without
the host's yes**:

- The listing is matched like Airbnb's. The first time, the host is asked once
  whether Vrbo #1400235 is this property.
- The calendar still decides which nights are booked. The stay is
  `vouchedBy: "reader"`.

Any other Vrbo email, from a change to a cancellation to an accepted request,
still goes on the Other path with the host's yes, as before. With the switch
off, nothing changes.

### 2. Guest text is never a booking

With Booking platforms on, these emails are refused as `guest-message`, before
any reading. Nothing is stored but the hash, and nothing is asked of the host:

- From a Vrbo sender: a subject starting `Inquiry from`, `Re:`, `Fwd:`,
  `Message from`, or naming a message ("sent you a message", "new message").
- From a Booking.com sender: a subject that says "new message" or "through
  Booking.com", or a From display name ending "through Booking.com".

This holds whatever the agent passes as `extracted`. Before, an inquiry from
`sender@messages.homeaway.com` with fields the agent made up reached the host's
ask as a booking.

### 3. Booking.com: the parts Booking.com wrote must agree

`src/hub/bookingComEmail.ts`, `readBookingComNotice(email)`, reads the subject
`Booking.com - New booking! (<number>, <weekday>, <date>)`. US
(`Sunday, August 2, 2020`) and UK (`Sunday, 2 August 2020`) dates are both read.
On the Other path, for a Booking.com email with that subject:

- `kind` has to be `confirmed`;
- `reference` has to be that number;
- `checkIn.date` has to be that arrival day.

Otherwise the fields are refused (`bad-fields`), naming the one that's wrong. The
host's yes is still needed, because the checkout and guest count aren't in the
email: the agent reads them elsewhere. These checks need no new switch: they
only refuse.

**No Booking.com reader that skips the host's yes.** The email holds too little:
a reader would give a stay with no checkout. The calendar already has the dates,
and Booking.com sends no times. Revisit if a modified or cancelled sample shows
more.

### 4. Guest-message readers: not built

Only the subjects and senders of Vrbo inquiries and Booking.com messages are
known, not the body around the guest's words. A reader guessing where the
words start would hand the host a wrong draft. See "What's missing" below.

## What's missing, for Saad to decide on a test account

Each one is a single email, with names, phones and codes blacked out. A
screenshot of the email as Gmail shows it is enough for the layout; the full
headers (Gmail's "Show original") would also show the exact sender.

1. Vrbo: a **booking request accepted** (not an instant booking).
2. Vrbo: a **booking changed** (dates or guests).
3. Vrbo: a **booking cancelled**, by the guest and by the host.
4. Vrbo: a **guest's message** on a booked stay, and an **inquiry** in today's
   format.
5. Booking.com: a **modified booking** and a **cancelled booking**.
6. Booking.com: a **guest's message**, the property's copy.

A guest account alone can't produce these: they go to the host. Getting them
takes a listing on each platform (the test property listed and booked once by a
friend's account), or a host who forwards redacted copies. The booking
platforms design's own path still works too: with the host's okay,
`npm run booking:samples` writes out the Vrbo and Booking.com emails a host said
yes to.

## Safety gates

Rows in `docs/cleaner-core-safety-gates.md`, under **Booking platforms**:

- With the Vrbo reader off, a Vrbo instant booking waits on the host's yes, as
  before.
- With it on, an instant booking from the exact Vrbo sender moves the cleaning
  only through the calendar's own stay, and only for a listing the host
  confirmed as this property.
- A Vrbo inquiry from `sender@messages.homeaway.com`, a Booking.com message from
  `noreply@booking.com`, and any reply or forward change nothing and ask nothing,
  even with made-up fields.
- A subject that only ends like an instant booking (the guest's name carrying
  one), or whose dates disagree with the body, isn't read.
- A failed sender check on either Vrbo address changes nothing.

## Testing

All with made-up emails in the real layouts, made-up references and door codes,
and 555 numbers.

- `test/vrboEmail.test.ts`: both layouts, every refusal above, a stay over New
  Year, and a door code in the body.
- `test/bookingComEmail.test.ts`: both date orders and the refusals.
- `test/vrboBookingEmail.test.ts`: the desk end to end, with the switch off and
  on, the listing question, the guest-message refusals, and `no-reply@vrbo.com`.
- `test/otherBookingEmail.test.ts`: the Booking.com fields that must agree with
  the subject.
