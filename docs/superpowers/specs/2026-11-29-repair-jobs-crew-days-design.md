# Repair jobs: crew days, end-of-day photos, the clean around a repair block (#243)

Date: 2026-11-29. Issue: saadvz/PropertyCore#243, under #236. Builds on the bigger-repairs work
(`2026-11-17-bigger-repairs-design.md`) and the crew-code ruling (`2026-11-25-crew-code-confirm-design.md`).

## What's left on #243

The issue's "can start now" list still has three open pieces:

1. Cleaner Core moving the turnover clean around a repair block.
2. Each crew day's attendance, from visit records.
3. End-of-day photos for a multi-day job.

And one that changed: repair blocks were to be written to the booking calendar through the host's
booking software. That connection is closed (29 Nov). The decision in the project thread was to keep
the block in Property Core and warn the host the moment a booking lands on it. No calendar feed.

## Today's gaps in the code

- A crew's DONE text, or DONE on the visit page, finishes the whole job on the first workday.
- A crew's DONE text is logged against the one-visit id (`repair:<job>`), so the crew day's visit
  record never sees it.
- Photos have no day, so nobody can tell which day sent what.
- The host hears nothing at the end of a workday. "No one from the crew has come in yet" is the only
  crew note.
- A guest booking inside a repair block is only reported at the morning `check_fixes`.
- Cleaner Core doesn't know about repair blocks. A turnover clean on the checkout day before a block
  is done before the crew makes a mess, and the next guests arrive to the crew's dust.

## Design

### 1. A crew day's DONE (Fixer Core)

- `Job.crewDays?: { day, at, by }[]`: the workdays a crew said they were done with.
- A DONE (text or visit page) from the booked pro of a crew job, on a workday that isn't the last
  one, marks **that day** done. The job stays booked. The pro gets one short line naming the next
  workday. A second DONE the same day changes nothing.
- A DONE on the last workday (or after it) finishes the job, as today, and marks that day too.
- The host or agent's `record_done` still finishes the whole job.
- The day is the workday whose local date is today, else the latest workday that has started.
- The DONE text and the page's DONE are logged on the crew day's visit (`crew:<job>:<day>`), so the
  day's record takes its departure from them.
- The code text to a crew says "Reply DONE with photos at the end of each workday."

### 2. End-of-day photos

- `PhotoRef.day?`: the workday a crew's photo came on. Set on a text's photos and the page's.
- A crew keeps up to 10 photos per workday, and at most 200 for the job (my call: 10 is the
  one-visit cap, and 200 keeps a 3-month job's photos bounded).
- With no photos for a day the crew came, the end-of-day note says so. Nothing is sent to the pro.

### 3. Each crew day's attendance

- `crewAttendance(...)` in `src/fixer-core/crewAttendance.ts`, pure: one row per workday from the
  crew's windows, the derived visit records (#237), the photos and the DONEs. Each row has the
  window, `in` and `out` with what they came from, minutes on site, DONE, the photo count, and a
  status: `ahead`, `open`, `came`, `no-show` (a connected lock saw no one) or `not-known` (no lock,
  and no word or photo from the crew).
- **End-of-day note** (the account's "visits" switch, like the other visit notes): one host note per
  workday, an hour after its window ends (the same hour a lock from outside still counts after DONE),
  and only within the day after. Examples:
  - "Joe's Builders' crew on Mon, Nov 16: in at 8:05 AM, out at 4:50 PM, 6 photos."
  - "Joe's Builders' crew on Mon, Nov 16: in at 8:05 AM, no end-of-day photos."
  - "No one from Joe's Builders' crew came in on Mon, Nov 16."
  - Without a lock: "Joe's Builders' crew on Mon, Nov 16: DONE at 4:50 PM, 6 photos." or
    "Nothing came from Joe's Builders' crew on Mon, Nov 16: no DONE and no photos."
- **`crew_days` tool** (`jobId`): the rows, for the host's questions ("did they come Tuesday?").
  Arrival and departure are filled only with the "visits" switch on; DONE and photos always.
  `get_fixer_state` lists the same rows under each open crew job.

### 4. A booking on a repair block, at once

`check_fixes`' block news (open nights, and a guest stay inside a block, urgent) also runs on the
clock pass, right after each calendar read. Each is still told once. The host closes the dates on
each booking site themselves; `save_repair_block`'s reply already says so.

### 5. The turnover clean around a repair block (Cleaner Core)

- `cleaningAroundBlock(...)` in `src/cleaner-core/repairBlockClean.ts`, pure. A repair block is in a
  cleaning's gap when it starts on or after the checkout day, and before the next check-in day (or,
  with no next booking, within the 7 days a cleaning can move). Then the clean belongs after the
  repairs: the day after the block's last day, at the checkout clock time. When several blocks are in
  the gap, after the last one. When that start isn't 3 hours before the next check-in, there's no room.
- Cleaner Core reads the saved blocks from `fixer.json` (only while Fixer Core is active and not
  turned off), on each check:
  - `get_state`'s turnovers show `repairBlock: { firstDay, lastDay, moveTo }` or `noRoom: true`.
  - One host note per cleaning and suggested day: "The repairs on Wed, Dec 2 to Fri, Dec 4 come after
    the Tue, Dec 1 checkout, so the cleaning should come after them. Move it to Sat, Dec 5 at 11 AM?"
    or, with no room, that the next guests arrive before the crew is out.
- **The move itself is the existing `move_cleaning`**: the host's yes in two calls, the cleaner's
  update text, their YES, and their code following the new day. Nothing moves on its own: the host
  hears first, the cleaner is never texted without the host's yes.
- `move_cleaning` with no next check-in allows the day after the block even past the 7-day limit.
- A cleaning that hasn't been offered yet can't be moved (as today). Its note waits until the offer
  went out. My call: holding or rewording the offer touches the offer engine, and a block saved
  before the booking is rare.

## Not in this version

- A calendar feed of repair blocks (decided against in the thread on 29 Nov).
- Moving the clean without the host's yes.
- Texting the crew about missing photos.

## Tests (simulated days, no live service)

- `test/fixerCrewAttendance.test.ts`: the pure rows.
- `test/cleanerRepairBlockClean.test.ts`: the pure rule.
- `test/fixerCrewDaysSim.test.ts`: the real desk on a stepped clock over a made-up three-workday job
  (Mon to Wed) on a fake lock: day 1 the crew comes in, sends photos and DONE (the job stays booked),
  day 2 they come in and send no photos, day 3 no one comes; then a DONE on the last day finishes it.
  Each day's end-of-day note, `crew_days` and the visit page.
- A booking landing on a block is reported by `tick`, once.
- `test/cleanerRepairBlockMove.test.ts`: Cleaner Core's engine and desk with a saved block: the
  note, `get_state`, and `move_cleaning` to the suggested day with no next check-in.
