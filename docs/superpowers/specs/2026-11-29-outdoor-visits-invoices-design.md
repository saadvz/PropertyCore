# Outdoor visits and invoice checks

Date: 2026-11-29. Status: built on `claude/outdoor-visits-invoices-239` for review. The decisions below were made
by the builder from zakitka's 29 Nov notes, and each one is open to change in review.
Issue: saadvz/PropertyCore#239, the "Upgrades to Fixer Core" part. Builds on routine vendor visits
(`2026-11-20-vendor-visits-design.md`), visit records (`2026-11-19-visit-records-design.md`), camera departures
(`2026-11-25-camera-departures-design.md`) and the camera adapter (`2026-11-19-camera-adapter-design.md`).

## Why

The tester pays a lawn crew every week without knowing whether they came. #239's user story: "before I pay for a
recurring outdoor service like a lawn crew, I want proof the crew came and how long they stayed." A lawn crew never
comes inside, so the lock can't say. The outdoor cameras are the only thing that can.

## The rules

1. **An outdoor visit is a routine vendor visit with access `outside`.** It's a standing yes on an upkeep item,
   as in #237, with a third access beside `code` and `host`. There's never a door code: none on the lock, in a
   text, on the visit page, or in a code ask.
2. **The schedule makes the visit.** It's made when the lead time opens, confirmed at once, and its window goes in
   the visit log. The vendor doesn't need to text. A vendor who texts on the line is told the time once ("No door
   code is needed: the work is outside") and can move it, as any routine vendor can.
3. **The cameras check it.** The span is an hour before the visit's hours to an hour after, on the property's
   picked outdoor cameras. Camera events in that span are counted like a stay's, so our own count is there.
   - `seen`: a person was seen (our count of 1 or more, or Ring's person label with no count).
   - `waiting`: nobody seen yet, and the day isn't over.
   - `camera-off`: nobody seen, and a camera was offline in the span.
   - `no-video`: nobody seen, but the camera noted motion it kept no video for (Ring's 416, per the 29 Nov counting
     update) or that never got a count.
   - `not-seen`: nothing the cameras recorded showed anyone.
   - `no-camera`: the account's cameras aren't read.
4. **A sighting supports the visit. Nothing confirms it.** This keeps #275's rule: a camera can't say who it saw.
   Nobody seen is weaker evidence than someone seen, and every host line says so.
5. **A missed week is flagged at the end of the day.** At the local midnight after the visit, the check is final.
   Anything but `seen` is one note for the host, on the host-alert clock. It says what the camera can and can't
   tell, and whether a DONE came. A visit nobody said DONE for is then closed by the schedule (`done.by:
   "schedule"`), so next week's visit comes due. That close never counts as DONE.
6. **How long they stayed** is given as the span of sightings, first to last (`seenMinutes`), when there are two or
   more. It's labelled as sightings, not time on site, because nobody is seen arriving or leaving. Outdoor visits
   take no arrival from the lock, so the hours log keeps their rows as `scheduled`.

## Invoices

**Where an invoice comes from.** Either the vendor's email, which the host's agent reads in the host's mail, or the
host's own word for a paper bill or an app (`fromHost`). There's no invoice code anywhere else.

- **Email is untrusted input, as in #269.** Only a saved pro's exact address counts. These are each noted without
  their body, and they keep and match nothing: a stranger's email, a forward, or one whose Authentication-Results
  (passed when the mail connector shows it) fails its sender check. A second copy, by message id or body, is kept once.
- **The agent's reading is checked against the email.** Every date and amount it passes has to be in the email as
  received. Otherwise the call is refused.
- **Kept append-only** in `invoices.jsonl`, mode 0600. Each code the property knows and every run of 4 or more digits
  are taken out of the body. A reference that holds a code is refused.

**What "verified" means.** Each billed date is matched to that vendor's visit on that local day. Like visit
records, the match is worked out again on every read, so a count or a DONE that arrives later changes the answer.

| Status | When |
| --- | --- |
| `verified` | Outdoors: someone seen. Indoors: their own code (or the only unnamed code) opened the door, a lock from outside close to DONE, or a person seen close to DONE |
| `own-word` | Only their DONE, the visit page or a service notice |
| `not-seen` | The lock or cameras were read and show nobody |
| `cant-tell` | Outdoors: camera offline, no video, or no camera read |
| `waiting` | The visit's day isn't over |
| `no-visit` | No visit by this vendor that day, or it was called off |
| `billed-before` | The visit is on an earlier invoice |

A line over the visit's usual price or estimate carries `overCents`. An invoice is `ready` only when every line is
`verified`, none is over, and the lines add up to the total.

**What the host sees.** `tellHost`, from `save_invoice`, `list_invoices` and `check_fixes`' `invoices`, for unpaid
ones. It says how many visits check out, then one sentence for each that doesn't. For a billed visit with no sighting,
it says: "Nobody was seen on the cameras in the visit's hours. A camera can miss someone, so this is weaker than a
sighting." When the camera kept no video, or was offline, it says that and that it can't tell.

**Paying.** Fixer Core never pays. `mark_invoice_paid` is the host's own record that they did. It's a two-call yes,
and the question names every billed visit that doesn't check out. The paid line keeps those dates.

## Switches

Two new switches on `/admin`, off by default:

- `outdoor`, Outdoor visits. It needs Visit records and Cameras on for the same account.
- `invoices`, Invoice checks. It needs Visit records on.

`FEATURES_OFF` takes both.

## Not in this version

- Lawn and pool aren't asked about at Fixer Core's setup. Setup's cards hold at most five trades. The host adds
  these pros with `save_pro`.
- Outdoor visits still avoid stays, through the booking gate. That keeps guests out of the sightings, but a lawn crew
  could work during a stay. If hosts want that, it's a follow-up.
- No hours-log change. An outdoor visit closed by the schedule is a `scheduled` row, which the hours-log thread may
  want to treat differently.
- Photos from the vendor as evidence, and reading invoices from PDF attachments.

## Testing

`test/outdoorVisits.test.ts`, all on fakes: the fake lock, fake camera lines and counts, fake texts, 555 numbers and
a made-up code. The acceptance run covers eight weeks of weekly lawn care on a stepped clock, with a made-up calendar
whose stay moves one visit. Each week's camera shows a different picture: seen, Ring's label only, a car only, no
video, and offline. Two invoices come by email. The December one has a stranger's copy, a forward, a spoof, a misread
and a duplicate. The January one bills one visit again, bills a day with no visit, and has one line over the usual
price. With `OUTDOOR_SIM_REPORT` set, the run writes a markdown report of the eight weeks.
