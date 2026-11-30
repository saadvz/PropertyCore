import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, staysFrom } from "./calendar";
import { localTime, MINUTE } from "./clock";
import { writeReport } from "./report";
import { SIM_ZONE, simWorld, type SimProperty, type SimWorld } from "./world";

/**
 * A quarter of turnovers (saadvz/PropertyCore#240), shown by simulation instead of waiting a quarter. Thirteen
 * weeks of made-up stays from Monday 4 January 2027, two turnovers a week, at a property with a connected lock,
 * across the March clock change. For every turnover the cleaner is offered the cleaning and says YES, gets a code
 * of their own at checkout, types it at the door, cleans, locks up and texts DONE. The visit record then has to
 * name them, with their time on site from the lock.
 *
 * Two named cleaners: Ana for the first half, Bea after the host changes cleaners. Made-up people, 555 numbers, a
 * fake lock; no code's digits are printed.
 *
 * `npm run simulate` runs the whole quarter (about a minute). The everyday test run does the first three weeks of
 * the same scenario, cleaner change included, so the suite stays quick.
 */

const FULL = Boolean(process.env.SIM_FULL?.trim());
const WEEKS = FULL ? 13 : 3;
const SLOW = 900_000;
const HOST = "+15555550100";
const DOOR = "sim-front-door";
const PEOPLE = { Ana: "+15555550101", Bea: "+15555550102" } as const;
type Name = keyof typeof PEOPLE;
const at = (day: string, time: string) => localTime(day, time, SIM_ZONE);

const FIRST = "2027-01-04";
/** Each week: Monday to Friday, then Friday to Sunday. The house is empty Sunday night. */
const STAYS = staysFrom(FIRST, Array.from({ length: WEEKS }, () => [[4, 0], [2, 1]] as const).flat(), "sim-stay");
const TURNOVERS = STAYS.length;
/** The host changes cleaners on the Monday after this many weeks. */
const ANA_WEEKS = Math.ceil(WEEKS / 2);
const CHANGE_DAY = addDays(FIRST, ANA_WEEKS * 7);
const cleanerOf = (index: number): Name => (index < ANA_WEEKS * 2 ? "Ana" : "Bea");

/** How each turnover goes: minutes after the code text that the cleaner arrives, minutes on site, and whether they lock the door behind them. */
function plan(index: number): { arriveAfter: number; onSite: number; locksUp: boolean } {
  // The second Sunday: the cleaner texts DONE and leaves without locking the door from outside.
  if (index === 3) return { arriveAfter: 20, onSite: 140, locksUp: false };
  // The third Friday, with guests due at 4 PM: the cleaner turns up at 2:20 PM and finishes ten minutes before check-in.
  if (index === 4) return { arriveAfter: 200, onSite: 90, locksUp: true };
  // Every other turnover: in within a quarter of an hour of the code, two to three hours on site.
  return { arriveAfter: 5 + ((index * 7) % 10), onSite: 120 + ((index * 13) % 70), locksUp: true };
}

interface Went {
  index: number;
  who: Name;
  codeSentAt: string;
  codeName: string;
  arrived: string;
  left: string;
  minutes: number;
}

let w: SimWorld;
let p: SimProperty;
const went: Went[] = [];
const hostSaid: string[] = [];
let started = 0;
let holdTimes = false;
type Visit = { id: string; kind: string; who: string; lock: boolean; window: { from: string; until: string }; arrival?: { at: string; source: string }; departure?: { at: string; source: string; timeFrom: string; lockCheck: string }; minutes?: number; flags: string[] };
let visits: Visit[] = [];
/** The cleanings as the record listed them the morning of the change of cleaner, before it. */
let beforeChange: Visit[] = [];

/** Every cleaning in the visit record from the first check-in to `untilDay`, read 30 days at a time as list_visits allows. */
async function cleanings(untilDay: string): Promise<Visit[]> {
  const byId = new Map<string, Visit>();
  for (let from = addDays(FIRST, -1); from <= untilDay; from = addDays(from, 30)) {
    for (const visit of (await p.tool("list_visits", { from, to: addDays(from, 29) })).structured!.visits as Visit[]) if (visit.kind === "cleaning") byId.set(visit.id, visit);
  }
  return STAYS.map((stay) => byId.get(`cleaning:${stay.uid}`)).filter((visit): visit is Visit => !!visit && visit.window.from <= at(untilDay, "23:59"));
}

beforeAll(async () => {
  w = await simWorld({ start: "2027-01-02T15:00:00.000Z", features: ["locks", "visits"] });
  p = w.addProperty("Scratch Lane");
  p.setStays(STAYS);

  // The cleaners, played: YES to cleaning texts, YES to each offer, then on the day: arrive, type the code, clean,
  // lock up, text DONE.
  for (const name of Object.keys(PEOPLE) as Name[]) {
    const phone = PEOPLE[name];
    w.whenTexted(phone, /Reply YES to get cleaning texts/, "YES", { afterMinutes: 5, name: `${name} says YES to cleaning texts` });
    w.whenTexted(phone, /Reply YES to schedule it/, "YES", { afterMinutes: 20, name: `${name} takes the cleaning` });
    w.whenTexted(phone, /Door code:/, () => {
      const index = started++;
      const turn = plan(index);
      const codeSentAt = w.clock.iso();
      w.at(new Date(w.clock.now().getTime() + turn.arriveAfter * MINUTE), `${name} arrives and types the code`, async () => {
        const code = p.codesOn(DOOR).find((item) => /^Cleaning/.test(item.name));
        const press = await p.keypad(DOOR, code?.name ?? "no code on the lock", name);
        if (!press.opened) throw new Error(`${name}'s code didn't open the door at ${w.clock.iso()}: ${press.why}`);
        const arrived = w.clock.iso();
        w.at(new Date(w.clock.now().getTime() + turn.onSite * MINUTE), turn.locksUp ? `${name} locks up and texts DONE` : `${name} texts DONE and leaves without locking the door`, async () => {
          if (turn.locksUp) await p.lockUp(DOOR, name);
          await w.textFrom(phone, "DONE");
          went.push({ index, who: name, codeSentAt, codeName: code!.name, arrived, left: w.clock.iso(), minutes: turn.onSite });
        });
      });
    }, { afterMinutes: 0 });
  }

  // The host, played: the usual times stand. They say so whenever the agent asks, and again once each turnover's
  // code has gone out, because on one-to-one texts confirm_times only times the nearest turnover that hasn't started.
  const usualTimes = async () => {
    if (holdTimes) return;
    hostSaid.push(String((await p.call("confirm_times", { checkout: "11:00", checkIn: "16:00" })).structured?.next ?? "refused"));
  };
  w.whenHostTold(/^Is check(out|-in) at .* still /, usualTimes, { afterMinutes: 30, name: "The host says the usual times stand" });
  w.whenHostTold(/^Sent \w+ the code for the /, usualTimes, { afterMinutes: 30, name: "The host says the usual times stand for the next turnover too" });

  await p.setUpCleaning({ host: HOST, cleaner: PEOPLE.Ana, cleanerName: "Ana" });
  await p.connectDoors([{ id: DOOR, name: "Front door" }], { cleaners: "automatic" });

  // The change of cleaner: the host holds off on the next turnover's times that Sunday, and on Monday morning
  // tells the agent Bea cleans from now on.
  w.lookAt(at(addDays(CHANGE_DAY, -1), "09:00"), () => void (holdTimes = true));
  w.lookAt(at(CHANGE_DAY, "08:00"), async () => void (beforeChange = await cleanings(addDays(CHANGE_DAY, -1))));
  w.at(at(CHANGE_DAY, "09:00"), "Monday 9 AM: the host says Bea is the cleaner from now on", async () => {
    await p.tool("save_people", { host: HOST, cleaner: PEOPLE.Bea, cleanerName: "Bea", groupChat: "cleaner-only" });
    holdTimes = false;
    await usualTimes();
  });

  // Checkout days run on a 30-minute step; the days between, on a 3-hour one.
  const checkoutDays = new Set(STAYS.map((stay) => stay.checkout));
  const localDay = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: SIM_ZONE }).format(now);
  await w.runUntil(at(addDays(FIRST, WEEKS * 7), "15:00"), { stepMinutes: (now) => (checkoutDays.has(localDay(now)) ? 30 : 180) });

  visits = await cleanings(addDays(FIRST, WEEKS * 7));
}, SLOW);

const fmt = (iso: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: SIM_ZONE, ...options }).format(new Date(iso));

afterAll(() => {
  if (!w) return;
  const byId = new Map(visits.map((visit) => [visit.id, visit]));
  const minutes = went.map((turn) => turn.minutes);
  const renamed = visits.filter((visit, index) => cleanerOf(index) === "Ana" && visit.who !== "Ana").length;
  writeReport(w, FULL ? "turnovers-a-quarter" : "turnovers-three-weeks", {
    title: FULL ? "A quarter of turnovers, each logged to a named cleaner with time on site (#240)" : "Three weeks of turnovers (the short run of the quarter scenario, #240)",
    about: `${WEEKS} weeks of made-up stays from Monday 4 January 2027, two turnovers a week (Friday, with guests arriving at 4 PM, and Sunday), at a property with a connected lock. Ana cleans for the first ${ANA_WEEKS} weeks; then the host changes cleaners and Bea takes over. The service ran on a simulated clock, 30 minutes a step on checkout days and 3 hours a step between them${FULL ? ", across the clock change on Sunday 14 March" : ""}.`,
    found: [
      `All ${TURNOVERS} turnovers are in the visit record with a named cleaner: ${went.filter((turn) => turn.who === "Ana").length} done by Ana, ${went.filter((turn) => turn.who === "Bea").length} by Bea.`,
      renamed > 0
        ? `A gap: up to the change of cleaner, Ana's ${ANA_WEEKS * 2} visits were under her name. After the host made Bea the cleaner, ${renamed} of them read "Bea" in the record. The table below is the record as it read at the end.`
        : "Changing cleaners did not rename the earlier visits: Ana's stay under her name.",
      `Every arrival time comes from the lock, from that cleaner's own code. Time on site runs from ${Math.min(...minutes)} to ${Math.max(...minutes)} minutes and matches what the scenario had each cleaner do, to the minute.`,
      "Each turnover had its own code, good only from checkout to the next check-in, sent to the cleaner alone at 11 AM and taken off the lock at DONE. No code was left on the lock at the end.",
      "The Sunday the cleaner left without locking the door, the departure time is the DONE text's own, and the record says the lock didn't confirm it.",
      "The Friday the cleaner arrived at 2:20 PM with guests due at 4 PM, the visit is marked late, at risk and not ready, and the host was told at 3 PM that the cleaning wasn't marked done.",
      ...(FULL ? ["After the clocks changed on 14 March, checkout stayed 11 AM at the property and the codes' hours moved with it."] : []),
      "On one-to-one texts, a host's answer about times goes to the nearest turnover that hasn't started. Here the played host states the usual times again each time a code goes out. Without that, the turnover after next is asked about once, the answer lands on the wrong one, and it is never offered to the cleaner.",
    ],
    tables: [
      {
        heading: "Turnover by turnover, from the visit record",
        columns: ["Checkout", "Cleaner", "Arrived", "Left", "Minutes on site", "Arrival from", "Departure time from", "Flags"],
        rows: STAYS.map((stay) => {
          const visit = byId.get(`cleaning:${stay.uid}`);
          if (!visit) return [stay.checkout, "not in the record", "", "", "", "", "", ""];
          return [
            fmt(visit.window.from, { weekday: "short", month: "short", day: "numeric" }),
            visit.who,
            visit.arrival ? fmt(visit.arrival.at, { hour: "numeric", minute: "2-digit" }) : "none",
            visit.departure ? fmt(visit.departure.at, { hour: "numeric", minute: "2-digit" }) : "none",
            visit.minutes === undefined ? "" : String(visit.minutes),
            visit.arrival?.source ?? "",
            visit.departure?.timeFrom ?? "",
            visit.flags.join(", ") || "none",
          ];
        }),
      },
    ],
    timeZone: SIM_ZONE,
    hide: ["wake", "log", "tool"],
  });
  w.close();
});

describe(`${FULL ? "a quarter" : "three weeks"} of turnovers (#240), simulated`, () => {
  it("has the cleaner at every turnover, in order, each let in by a code of their own", () => {
    expect(went.map((turn) => turn.index)).toEqual(Array.from({ length: TURNOVERS }, (_, index) => index));
    expect(went.map((turn) => turn.who)).toEqual(went.map((turn) => cleanerOf(turn.index)));
    // One code per turnover, never reused, and none left on the lock.
    expect(new Set(went.map((turn) => turn.codeName)).size).toBe(TURNOVERS);
    expect(p.codesOn(DOOR)).toEqual([]);
    // Each code went out at 11 AM at the property on its checkout day, whatever the season's clock.
    expect(went.map((turn) => turn.codeSentAt)).toEqual(STAYS.map((stay) => at(stay.checkout, "11:00")));
  });

  it("logs every turnover with the arrival from the lock and the time on site, to the minute", () => {
    expect(visits.map((visit) => visit.id)).toEqual(STAYS.map((stay) => `cleaning:${stay.uid}`));
    expect(visits.map((visit) => [visit.lock, visit.arrival?.source, visit.arrival?.at, visit.departure?.at, visit.minutes])).toEqual(went.map((turn) => [true, "lock", turn.arrived, turn.left, turn.minutes]));
    // What the scenario had each cleaner do is what the record says.
    expect(visits.map((visit) => visit.minutes)).toEqual(STAYS.map((_, index) => plan(index).onSite));
  });

  it("names the cleaner on every turnover: the first cleaner's while they clean, the new cleaner's after the change", () => {
    expect(beforeChange.map((visit) => visit.who)).toEqual(Array.from({ length: ANA_WEEKS * 2 }, () => "Ana"));
    expect(visits.slice(ANA_WEEKS * 2).map((visit) => visit.who)).toEqual(Array.from({ length: TURNOVERS - ANA_WEEKS * 2 }, () => "Bea"));
    // After the change, nothing more goes to Ana.
    const changedAt = at(CHANGE_DAY, "09:00");
    expect(w.timeline.filter((entry) => entry.kind === "text-out" && entry.at > changedAt && entry.text.startsWith(`To ${PEOPLE.Ana}:`))).toEqual([]);
  });

  // A known gap, found by this simulation: Cleaner Core rewrites every cleaning's window with the current cleaner's
  // name (syncVisitWindows in src/cleaner-core/core.ts), finished cleanings included, so after a change of cleaner
  // the earlier visits read as the new cleaner's. When that is fixed this test passes: change `it.fails` to `it`.
  it.fails("keeps the first cleaner's name on their finished visits after the host changes cleaners (#240)", () => {
    expect(visits.map((visit) => visit.who)).toEqual(STAYS.map((_, index) => cleanerOf(index)));
  });

  it("says where each departure time came from, and flags the late arrival before a same-day check-in", () => {
    // Locked up from outside as they left: the lock gives the time. No lock event: the DONE's own time, unconfirmed.
    expect(visits.map((visit) => visit.departure?.timeFrom)).toEqual(STAYS.map((_, index) => (plan(index).locksUp ? "lock" : "done")));
    expect(visits[3]!.departure?.lockCheck).not.toBe("matched");
    expect(visits[4]!.flags).toEqual(["late", "at-risk", "not-ready"]);
    expect(visits.filter((_, index) => index !== 4).flatMap((visit) => visit.flags)).toEqual([]);
    const late = STAYS[4]!.checkout;
    // An hour before the guests are due, the host hears the cleaning isn't done yet. On no other Friday.
    expect(w.hostNews.filter((news) => /the cleaning isn't marked done/.test(news.text)).map((news) => news.at)).toEqual([at(late, "15:00")]);
  });

  it("gives each code to its cleaner alone, and shows no code to anyone reading the timeline", () => {
    const codeTexts = w.texts().filter((text) => /Door code:/.test(text.body));
    expect(codeTexts.map((text) => text.to)).toEqual(STAYS.map((_, index) => PEOPLE[cleanerOf(index)]));
    const page = w.timeline.map((entry) => w.redact(entry.text)).join("\n");
    expect(page).toContain("Door code: [code].");
    expect(page).not.toMatch(/Door code: \d/);
  });

  it.runIf(FULL)("keeps checkout at 11 AM at the property after the clocks change on 14 March", () => {
    const before = visits.find((visit) => visit.id === "cleaning:sim-stay-19")!; // Friday 12 March
    const after = visits.find((visit) => visit.id === "cleaning:sim-stay-21")!; // Friday 19 March
    expect([before.window.from, before.window.until]).toEqual(["2027-03-12T16:00:00.000Z", "2027-03-12T21:00:00.000Z"]);
    expect([after.window.from, after.window.until]).toEqual(["2027-03-19T15:00:00.000Z", "2027-03-19T20:00:00.000Z"]);
  });
});
