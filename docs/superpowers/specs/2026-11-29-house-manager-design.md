# House manager: turnover check, manager's log, empty-house alerts (#240)

## What it's for

A host whose house is run by a manager and the manager's crew wants three things from Property Core:

1. Every turnover logged to the named people who did it, with each person's time on site.
2. Each turnover checked against the standard in the management agreement.
3. When a sensor says something is wrong at an empty house, a quick way to send someone local in with their own
   code, and that visit logged.

There is no real manager or agreement yet. A made-up manager (Dana Reyes), a made-up crew (Lee Park, Sam Ortiz) and a
made-up standard stand in for them. The standard is data the host can change, so a real agreement only means saving
new numbers.

All of it is behind the account's **House manager** switch (`manager`) on `/admin`, off by default.

## People and codes

The manager and each crew member are standing people (#180) with the new roles `manager` and `crew`, added with
`add_standing_code` after the host's yes and the person's own YES. Each gets their **own** code. There's no shared
crew code.

- A crew member's or manager's code is live only for turnovers: from an hour before each cleaning to the cleaning's
  end, the cleaning open now, else the next one. Between turnovers it's off the lock. The same digits move to the next
  cleaning, so nobody has to learn a new code.
- For a walk-through outside a turnover, the host saves an expected visit with the manager's phone. Those entries go
  in the manager's log too.
- Each code's name on the lock ("Standing …") is saved in `visit-codes.json` with the person's standing id
  (`{ role: "shared", standingId }`), and an expected visit's code with its visit id (`{ role: "visitor", visitId }`).
  `door-grants.json` prunes a grant a day after it ends, so the visit log's code names are what keep an old entry
  someone's.

## The turnover check

`turnover_checks` builds one check per cleaning in a span (a quarter by default), from the visit log and the cleaning
job's photos. Nothing is stored, so a changed standard applies to past turnovers too.

- **Entries:** every unlock on a crew member's code is theirs, until the next lock from the outside within 12 hours.
  Any other unlock in the window is listed as unnamed.
- **Closes** on the crew's exit after DONE, or when the window ends with nobody out.
- **Rules**, from the standard: arrived within N minutes of the window's start, at least M minutes on site, DONE with
  at least P photos, out at least Q minutes before check-in, every entry on a named person's code, locked from outside
  at the exit. Each rule says what it saw, in plain words.

The made-up standard is 30 minutes to arrive, 90 minutes on site, 3 photos, out 30 minutes before check-in, named
entries and locked at the exit. `turnover_standard` reads it back. With a new standard it asks the host first (two
calls), then saves it to `manager.json`. Unknown fields, out-of-range numbers and a name with a run of digits are
refused.

## The manager's log

The hours log (#236) reads `managerSources`: rows of kind `manager-visit` (code `MGR-1`, "Manager or crew on site")
in a log keyed by a hash of the manager's standing id and named "<manager> (house manager)". The cleaner's own log
keeps its name, so the two don't read as one person. A row inside a turnover window is named "Turnover cleaning after
the <day> checkout". The owner's log never gets these rows. Row kind set 3 adds `manager-visit` and `urgent-visit`.

## Empty-house sensor alerts

A thermostat or noise sensor in the host's lock-partner account can be kept with `save_locks`' `sensors`. The partner's
`thermostat.temperature_threshold_exceeded`, `…no_longer_exceeded` and `noise_sensor.noise_threshold_triggered` events
are written to the visit log as `sensor` lines. With the switch on, the host hears about it once per episode through
`check_now`:

- Guests staying: the reading, and to check with them first.
- Nobody staying: the reading, and an offer to send the manager or someone else local in, with their own code for the
  next 2 hours. This one is urgent.
- Back inside its limit: one line saying so.

## Urgent visits

`urgent_visit` takes a name, a mobile, an optional reason and hours (1 to 6, 2 by default). It goes through the
expected-visit desk's own question and confirmation, as a visit the host arranged (`confirmedVia: host-arranged`),
from now (rounded down to 5 minutes) for those hours, today. After the yes, the code goes on the lock at once instead
of on the next lock round. The link is kept in `manager.json`'s `urgent`. `list_urgent_visits` shows each one's
entries and minutes. The visit's entry goes in that person's own helper log (`MGR-2`, "Urgent visit: <reason>"). It
needs Expected visits and Connected locks on, and never runs during a guest's stay.

## Copy for the design pass

New host-facing lines: the sensor alerts (occupied, empty, back inside its limit), the `add_standing_code` manager and
crew questions, the standard read-back, the urgent visit's question and reply, the log name "<manager> (house
manager)", and the hours log activity names "Manager or crew on site" and "Urgent visit to an empty house".

## Proven by

- `test/managerTurnover.test.ts`: the check, the standard as data, the crew code window.
- `test/managerSensors.test.ts`: sensor alerts through the hosted webhook, and the partner's event types.
- `test/managerHosted.test.ts`: the switch, roles, the two-call standard and urgent visit, names after a prune.
- `test/sim/managerQuarter.test.ts`: a quarter of turnovers on the shared stepped clock (#236).
