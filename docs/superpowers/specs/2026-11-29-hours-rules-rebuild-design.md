# Hours log: rebuild every month when the owner-row rules change (#238)

The last code item in #238's acceptance list: "Rows are derived and can be rebuilt if the owner-row rules
change." Rows were already rebuilt on every read, and a rules version bump already refused the export of a
month confirmed under the old version. What was missing, found by reading `ownerRules.ts`, `sources.ts`,
`month.ts` and `desk.ts`:

1. **The rules weren't a value.** `OWNER_KINDS`, `KINDS_OFF` and `OWNER_RULES_VERSION` were constants, so no
   test could build a month under a different version, and nothing proved a rule change rebuilds anything.
2. **A rule change could lose a host's approval for good.** A confirmation kept the month's owner facts as
   routed by the rules of the day (`log === "owner"`). Confirm under a version that moves a kind out of the
   owner's log, and that kind's facts weren't kept. If its record had been replaced (a moved booking loses its
   `hostYes`), a later version that moves the kind back had nothing to bring back.
3. **A month confirmed before #18 stayed on the old row kinds forever**, even after a rule change made the host
   confirm it again.
4. **The host couldn't see what a rule change did.** The review only said `stillMatches: false`.
5. **A second export didn't know about the first.** Confirming again rewrote the month's record without
   `exportedAt`, so the agent was told to write the month as if it were new, and could add a second copy of
   it beside the first in the host's spreadsheet.

## What changes

- `ownerRules.ts`: `OwnerRules { version, ownerKinds, kindsOff, what }` and `RULE_VERSIONS`, oldest first,
  only ever added to. `CURRENT_RULES` is the last; `OWNER_RULES_VERSION`, `OWNER_KINDS` and `KINDS_OFF` are
  read from it, so nothing else changes. Version 1 is today's rules exactly. A test checks the versions run
  1, 2, 3 and each has a sentence.
- `routeFact`, `rawFacts`, `factsFrom` and `buildMonth` take the rules (default: current). `sourceFacts` gives
  the facts as the sources gave them, before any rule sorts them.
- A confirmation keeps every one of the host's facts in the month as the records gave them (`actor ===
  "host"`), whatever the rules did with them. They're rebuilt under whichever rules apply, like the live
  ones. hours.json still never holds rows, and fingerprints don't move: the October fixture's
  confirmed fingerprint is unchanged.
- The desk builds under the last of `HoursDeps.rules` (default `RULE_VERSIONS`; only tests pass made-up later
  versions). A month confirmed under an older version is built with every row kind, and confirming it again
  saves the current kind set.
- `review_hours` on a confirmed month that no longer matches puts one line first in `needs`, and, when the
  rules changed, a `changes` block: the month built under the version it was confirmed with against the
  month built under the current one, from the same records, so it's the rule change alone, row by row
  (`added`, `removed`, `changed` with `was` and `now`), plus `recordsChanged` when the records moved too.
- Confirming again keeps earlier exports in `writtenBefore`. `export_hours` then gives `replaces:
  { writtenAt }` and tells the agent to write the month in place of the old rows, never beside them.

## What doesn't change

- The rules themselves. Version 1 is today's; the tax professional's review is still to come, and nothing here
  says what counts toward any tax test. The made-up versions 2 to 4 live only in tests.
- No new tool, flag or setting. All of it is behind the Hours log switch, like the rest of the hours log. No
  clock or rules override is reachable on the hosted service: `HoursDeps.rules` is set only by tests.
- A month whose rules and rows still match exports exactly as before.

## Adding the next version

Add an entry to `RULE_VERSIONS` with the next version, its owner kinds, its kinds left out, and one sentence
for the host. Don't edit an earlier entry. Every month confirmed under an older version then waits for the
host's yes again, with the change shown row by row.

## The Dec 1 rehearsal

`test/hoursNovemberExport.test.ts` runs the real desk over a made-up November on a stepped clock: five
turnovers (one running past midnight into Dec 1), the 1 AM hour Nov 1 repeats, a repair, two supply orders,
the host's approvals, house rules and own visit on their standing code, and the lock's entries. At Nov 30,
11:59 PM the month can't be confirmed; at Dec 1, 12:01 AM it reviews with nothing in `needs`, every checkout
matched and every door entry covered, confirms, exports with each tab cell for cell the review's rows, and
stores. December's records don't disturb it. Then a made-up rule change rebuilds it, shows the four rows it
moved, and the next export replaces the first.
