# Simulating days and weeks

Some checks on the roadmap (#236) are about time: a crew's code that moves across three days, four weeks of nightly
stay checks, a quarter of turnovers. This folder proves them now, by running the real service over a made-up clock,
instead of waiting for the dates.

```
npm run simulate            # every simulation, with a timeline for each in sim-reports/
npm run simulate -- crew    # only files in test/sim whose name starts with "crew"
npm test                    # the simulations also run with the rest of the suite
```

| Simulation | Period | What it shows |
| --- | --- | --- |
| [crewCode](crewCode.test.ts) | a week | A crew's code across three workdays, and each day's attendance (#243). |
| [stayNights](stayNights.test.ts) | four weeks | 22 nights through the nightly stay check, measured against a made-up host review (#239). |
| [turnovers](turnovers.test.ts) | a quarter | 26 turnovers, each logged to a named cleaner with time on site (#240). |
| [guestAutoReplies](guestAutoReplies.test.ts) | a month | 25 guest messages through December with auto-send off, on for three topics, partly off and back on: 7 replies go out on their own, every other one waits for the host with its reason (#336). |

The quarter takes over a minute, so `npm test` runs its first three weeks and `npm run simulate` runs all of it
(`SIM_FULL=1`).

## What a simulation is

`simWorld()` in [world.ts](world.ts) starts the shared service on this computer, in a temporary folder, exactly as
the hosted tests do. Its clock is a `SteppedClock` the scenario moves. At every step the simulator calls
`hostedClockRound` ([src/hosted/clockRound.ts](../../src/hosted/clockRound.ts)), the same function the service's
timer calls every 15 seconds, so whatever is due at that simulated time happens: an offer goes out, a code moves to
the next day, the night's check runs, the host hears that nobody came in.

Everything outside the service is a fake that keeps a record:

| Outside thing | In a simulation |
| --- | --- |
| Texts | An in-memory list. Only 555 test numbers; any other number stops the run. `w.textFrom(phone, body, { photos: 2 })` is a text with pictures. |
| The lock partner | `FakeLockAdapter`. `property.keypad()` types a code: the lock opens only inside the code's window, then reports the unlock through the signed webhook. |
| Cameras | The fake Ring. `property.motion()` posts a signed event, and says what the still shows when it's counted, or that Ring kept no recording. `property.cameraStatus()` takes a camera offline and back. |
| The booking calendar | A made-up one. `property.setStays()` changes it at any simulated time, which is what a booking, a change or a cancellation looks like. |
| The host's Alerts routine | A made-up address. Wake-ups are recorded and never sent. |
| The host's agent | Played by the simulator: it calls `check_now` and `check_fixes` every hour and on each wake-up, and what it is given to tell the host goes in `world.hostNews`. |
| The host | Played by the scenario: `property.approved()` gives the host's yes to a question, and `w.whenHostTold()` has them answer something the agent tells them. |
| Cleaners, pros, visitors | Played by the scenario: `w.textFrom()` for one text, or `w.whenTexted()` for someone who replies every time, like a cleaner who says YES to each offer. |

## What keeps it away from real people and the hosted service

[safety.ts](safety.ts) stops a run, with an error, when any of these is not true:

- The network is blocked. Simulations run only under the test runner, where `test/noPaidApis.ts` refuses every
  address but this computer's. The simulator proves the block is on before it starts anything.
- The shell isn't the hosted service and holds no real credentials (`RAILWAY_*`, `TOURCORE_HOME`, `SEAM_API_KEY`,
  the Ring secrets and so on).
- The service's folder is under the system's temporary folder.
- Every text goes to a 555 test number.

There is no clock override on the hosted service, and nothing here adds one. The hosted service's clock is the real
one. A simulated week uses its own made-up property, so it can't touch a real booking, a real job or the counting
week. Door codes are made up at run time and hidden in every timeline.

## Writing one

```ts
const w = await simWorld({ start: "2026-12-04T15:00:00.000Z", features: ["locks", "visits"] });
const p = w.addProperty("Scratch Lane");
await p.setUpCleaning({ host: "+15555550100", cleaner: "+15555550101", cleanerName: "Ana" });
await p.connectDoors([{ id: "sim-front-door", name: "Front door" }], { pros: "automatic" });

w.at("2026-12-07T13:10:00.000Z", "Monday 8:10 AM: Joe arrives", () => p.keypad("sim-front-door", codeName, "Joe"));
await w.runUntil("2026-12-10T20:00:00.000Z", { stepMinutes: 15 });

expect((await p.tool("list_visits", { from: "2026-12-06", to: "2026-12-10" })).structured?.visits).toEqual(...);
w.close(); // in afterAll
```

- Set up through the agent's tools (`setUpCleaning`, `setUpFixer`, `connectDoors`, `connectCameras`), so a scenario
  starts from what a real setup leaves behind.
- Plan what people do with `w.at(time, name, run)`: a text (`w.textFrom`), a keypad press, a camera event, a calendar
  change, a tool call. Each planned event runs at its own time and a clock round follows it.
- People who answer every time are played with `w.whenTexted(phone, /pattern/, reply, { afterMinutes })` and
  `w.whenHostTold(/pattern/, run, { afterMinutes })`. Register them before the setup that sends the first text.
- `w.runUntil(time, { stepMinutes })` steps the clock. Pick a step shorter than the shortest timing you check: the
  service's timer runs every 15 seconds, the simulator every `stepMinutes`, so "within one tick" there is "within
  one step" here. 15 minutes runs a week in about three seconds. `stepMinutes` can be a function of the simulated
  time, for a long run that only needs small steps on its busy days. The played agent's hourly check is most of a
  run's cost: a simulated day is about 0.6 seconds at any step under an hour.
- Local times: `localTime("2027-03-19", "11:00", SIM_ZONE)` from [clock.ts](clock.ts) follows the clock changes.
- Assert on records, not on the simulator: tool replies, `w.texts()`, `w.hostNews`, `p.codesOn(door)`, files under
  `p.root`.
- Call `writeReport()` in `afterAll` for a timeline a person can read. `tables` adds a table, like one row per night.
- A scenario for a feature that isn't on master yet lives with that feature's branch. When it finds a gap in the
  product, write the right behaviour as `it.fails(...)` with a note, so the fix turns it into a plain `it`.

## What it doesn't show

- What a host's bot would decide. The agent is played with fixed calls, so a simulation proves what the service does
  when `check_now` is called on time, not that a bot calls it.
- A real lock, a real camera or a real phone. The fakes follow the partners' contracts as the adapters read them.
  Live steps on the Seam sandbox lock have their own command (`npm run locks:sandbox-entry`, #303).
- Sign-ins ageing. A chat's sign-in is stamped once and never expires during a run.
