import { describe, expect, it } from "vitest";
import { doorEntries, turnoverCodeWindow, type CrewMember } from "../src/manager/crew";
import { MADE_UP_STANDARD, parseStandard, standardWords } from "../src/manager/standard";
import { checkTurnover, summarize } from "../src/manager/turnover";
import { buildVisits } from "../src/visits/derive";
import type { CodeNames, VisitEvent, WindowEvent } from "../src/visits/events";

/**
 * #240: the turnover check against the host's standard, with every entry logged to a named crew member and their time
 * on site. Made-up manager and crew, made-up code names, fake lock events. New York: 16:00Z is 11 AM on 4 Jan 2027.
 */

const NY = "America/New_York";
const CREW: CrewMember[] = [
  { id: "std_dana", name: "Dana Reyes", role: "manager", codes: ["standing dana"] },
  { id: "std_lee", name: "Lee Park", role: "crew", codes: ["standing lee"] },
  { id: "std_sam", name: "Sam Ortiz", role: "crew", codes: ["standing sam"] },
];
// Standing codes are written as shared in visit-codes.json, as #180 names them.
const CODES: CodeNames = { "Standing Dana": { role: "shared" }, "Standing Lee": { role: "shared" }, "Standing Sam": { role: "shared" }, Main: { role: "shared" } };
const connected: VisitEvent = { type: "lock-connection", id: "conn", at: "2026-12-20T00:00:00.000Z", connected: true };

const cleaning = (jobId: string, opts: Partial<WindowEvent> = {}): WindowEvent => ({
  type: "visit-window",
  id: `w-${jobId}`,
  at: "2027-01-01T00:00:00.000Z",
  visit: `cleaning:${jobId}`,
  kind: "cleaning",
  from: "2027-01-04T16:00:00.000Z",
  until: "2027-01-04T21:00:00.000Z",
  expectedAt: "2027-01-04T16:00:00.000Z",
  sameDay: true,
  checkIn: "2027-01-04T21:00:00.000Z",
  who: { role: "cleaner", name: "Dana Reyes" },
  ...opts,
});
const unlock = (id: string, at: string, codeName?: string): VisitEvent => ({ type: "lock", id, at, device: "Front door", action: "unlock", side: "outside", ...(codeName ? { codeName } : {}) });
const lockOut = (id: string, at: string): VisitEvent => ({ type: "lock", id, at, device: "Front door", action: "lock", side: "outside" });
const done = (id: string, at: string, visit = "cleaning:j1"): VisitEvent => ({ type: "message", id, at, direction: "in", role: "cleaner", visit, label: "done" });

function check(events: VisitEvent[], now: string, photos = 4, standard = MADE_UP_STANDARD) {
  const visit = buildVisits(events, { timeZone: NY, codeNames: CODES, now: new Date(now) }).visits.find((item) => item.kind === "cleaning")!;
  return checkTurnover({ visit, entries: doorEntries(events, CREW), photos, standard, timeZone: NY, now: new Date(now) })!;
}

const AFTER = "2027-01-04T22:00:00.000Z";
const good = [connected, cleaning("j1"), unlock("u1", "2027-01-04T16:05:00.000Z", "Standing Lee"), unlock("u2", "2027-01-04T16:20:00.000Z", "Standing Sam"), done("d1", "2027-01-04T18:40:00.000Z"), lockOut("l1", "2027-01-04T18:45:00.000Z")];

describe("the turnover check (#240)", () => {
  it("closes on the crew's exit after DONE, and logs each person by name with their time on site", () => {
    const result = check(good, AFTER);
    expect(result.status).toBe("met");
    expect(result.closedBy).toBe("exit");
    expect(result.crew.map((person) => [person.name, person.minutes])).toEqual([
      ["Lee Park", 160],
      ["Sam Ortiz", 145],
    ]);
    expect(result.unnamed).toEqual([]);
    expect(result.minutes).toBe(160);
    expect(result.date).toBe("2027-01-04");
    expect(result.results.every((rule) => rule.ok)).toBe(true);
    expect(result.results.map((rule) => rule.rule)).toEqual(["arrived", "time-on-site", "done-with-photos", "out-before-check-in", "named-entries", "locked-at-exit"]);
  });

  it("stays open until the exit, even after DONE", () => {
    const result = check(good.slice(0, 5), "2027-01-04T18:42:00.000Z");
    expect(result.status).toBe("open");
    expect(result.closedBy).toBeUndefined();
  });

  it("an entry on a code that isn't one person's misses the named-entries rule, and names when", () => {
    const events = [connected, cleaning("j1"), unlock("u1", "2027-01-04T16:05:00.000Z", "Main"), unlock("u2", "2027-01-04T16:20:00.000Z", "Standing Sam"), done("d1", "2027-01-04T18:40:00.000Z"), lockOut("l1", "2027-01-04T18:45:00.000Z")];
    const result = check(events, AFTER);
    expect(result.status).toBe("missed");
    expect(result.unnamed).toHaveLength(1);
    expect(result.results.find((rule) => rule.rule === "named-entries")).toMatchObject({ ok: false, detail: expect.stringContaining("11:05 AM") });
    expect(result.crew.map((person) => person.name)).toEqual(["Sam Ortiz"]);
  });

  it("checks late arrival, short time, too few photos and a late exit against the standard's own numbers", () => {
    const events = [connected, cleaning("j1"), unlock("u1", "2027-01-04T17:00:00.000Z", "Standing Lee"), done("d1", "2027-01-04T18:00:00.000Z"), lockOut("l1", "2027-01-04T20:45:00.000Z")];
    const result = check(events, AFTER, 1);
    const failed = result.results.filter((rule) => !rule.ok).map((rule) => rule.rule);
    // DONE at 1 PM, locked at 3:45 PM: the lock from outside is more than an hour after DONE, so it isn't the exit.
    expect(failed).toEqual(expect.arrayContaining(["arrived", "time-on-site", "done-with-photos", "locked-at-exit"]));
    expect(result.status).toBe("missed");
    expect(result.closedBy).toBe("window-end");
    // A looser standard from the host's agreement passes the same records.
    const loose = parseStandard({ arriveWithinMinutes: 90, minMinutesOnSite: 45, minPhotos: 1, lockedAtExit: false });
    expect(loose.ok).toBe(true);
    const again = check(events, AFTER, 1, (loose as { standard: typeof MADE_UP_STANDARD }).standard);
    expect(again.results.filter((rule) => !rule.ok).map((rule) => rule.rule)).toEqual([]);
  });

  it("nobody came in: missed once the window is over", () => {
    const result = check([connected, cleaning("j1")], AFTER);
    expect(result.status).toBe("missed");
    expect(result.results[0]).toMatchObject({ rule: "arrived", ok: false, detail: "Nobody came in by 11:30 AM." });
    expect(result.crew).toEqual([]);
  });

  it("summarizes a span: met, missed, all-named turnovers and minutes per person", () => {
    const one = check(good, AFTER);
    const two = check([connected, cleaning("j1")], AFTER);
    expect(summarize([one, two])).toEqual({ turnovers: 2, met: 1, missed: 1, open: 0, allNamed: 1, minutesByPerson: { "Lee Park": 160, "Sam Ortiz": 145 } });
  });
});

describe("the turnover standard as data (#240)", () => {
  it("is made up until the host saves theirs, and reads back in plain words", () => {
    expect(MADE_UP_STANDARD.name).toBe("Made-up standard (test)");
    expect(standardWords(MADE_UP_STANDARD)).toContain("At least 90 minutes on site.");
  });

  it("refuses unknown fields, out-of-range numbers and a name with a run of digits", () => {
    expect(parseStandard({ minutes: 3 })).toMatchObject({ ok: false });
    expect(parseStandard({ minMinutesOnSite: -1 })).toMatchObject({ ok: false });
    expect(parseStandard({ minPhotos: 2.5 })).toMatchObject({ ok: false });
    expect(parseStandard({ name: "Code 7 7 7 7 agreement" })).toMatchObject({ ok: false });
    expect(parseStandard({ name: "Lakeside agreement 2027" })).toMatchObject({ ok: true });
  });
});

describe("a crew member's code window (#240)", () => {
  const w = (id: string, from: string, until: string, at = "2027-01-01T00:00:00.000Z"): VisitEvent => ({ ...cleaning(id, { from, until, expectedAt: from }), id: `w-${id}-${at}`, at });

  it("is the cleaning open now, else the next, from an hour before it to its end", () => {
    const events = [w("a", "2027-01-04T16:00:00.000Z", "2027-01-04T21:00:00.000Z"), w("b", "2027-01-08T16:00:00.000Z", "2027-01-08T21:00:00.000Z")];
    expect(turnoverCodeWindow(events, new Date("2027-01-04T15:30:00.000Z"))).toEqual({ from: "2027-01-04T15:00:00.000Z", until: "2027-01-04T21:00:00.000Z" });
    expect(turnoverCodeWindow(events, new Date("2027-01-05T12:00:00.000Z"))).toEqual({ from: "2027-01-08T15:00:00.000Z", until: "2027-01-08T21:00:00.000Z" });
    // With none ahead, the last one, already over: nothing goes on the lock.
    expect(turnoverCodeWindow(events, new Date("2027-01-09T12:00:00.000Z"))).toEqual({ from: "2027-01-08T15:00:00.000Z", until: "2027-01-08T21:00:00.000Z" });
    expect(turnoverCodeWindow([], new Date())).toBeUndefined();
  });

  it("follows a moved window and drops a cancelled one", () => {
    const events: VisitEvent[] = [
      w("a", "2027-01-04T16:00:00.000Z", "2027-01-04T21:00:00.000Z"),
      w("a", "2027-01-04T18:00:00.000Z", "2027-01-04T22:00:00.000Z", "2027-01-02T00:00:00.000Z"),
      w("b", "2027-01-06T16:00:00.000Z", "2027-01-06T21:00:00.000Z"),
      { type: "visit-cancelled", id: "c-b", at: "2027-01-03T00:00:00.000Z", visit: "cleaning:b" },
      w("c", "2027-01-08T16:00:00.000Z", "2027-01-08T21:00:00.000Z"),
    ];
    expect(turnoverCodeWindow(events, new Date("2027-01-04T12:00:00.000Z"))).toEqual({ from: "2027-01-04T17:00:00.000Z", until: "2027-01-04T22:00:00.000Z" });
    expect(turnoverCodeWindow(events, new Date("2027-01-05T12:00:00.000Z"))?.from).toBe("2027-01-08T15:00:00.000Z");
  });
});
