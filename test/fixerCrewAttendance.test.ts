import { describe, expect, it } from "vitest";
import { crewAttendance, crewDayFor, nextCrewDay } from "../src/fixer-core/crewAttendance.js";
import type { CrewWindow } from "../src/fixer-core/crewDays.js";
import type { VisitRecord } from "../src/visits/derive.js";

/** Mon 16 to Wed 18 Nov, 08:00 to 17:00 New York. */
const W = (n: number): CrewWindow => ({ day: `2026-11-${n}`, from: `2026-11-${n}T13:00:00.000Z`, until: `2026-11-${n}T22:00:00.000Z` });
const WINDOWS = [W(16), W(17), W(18)];
const JOB = "job_abcdefghij";

function record(day: number, patch: Partial<VisitRecord> = {}): VisitRecord {
  const w = W(day);
  return {
    id: `crew:${JOB}:${w.day}`,
    kind: "crew-day",
    who: { role: "pro", name: "Joe's Builders", proId: "pro_joe" },
    window: { from: w.from, until: w.until, expectedAt: w.from, sameDay: false },
    lock: true,
    flags: [],
    times: { lateAt: w.from },
    rules: 2,
    ...patch,
  } as VisitRecord;
}

describe("crewAttendance", () => {
  it("gives one row per workday, ahead before each starts", () => {
    const rows = crewAttendance({ jobId: JOB, windows: WINDOWS, photos: [], now: new Date("2026-11-15T12:00:00.000Z") });
    expect(rows.map((r) => [r.day, r.status])).toEqual([
      ["2026-11-16", "ahead"],
      ["2026-11-17", "ahead"],
      ["2026-11-18", "ahead"],
    ]);
  });

  it("reads in, out, minutes and the day's own photos and DONE", () => {
    const rows = crewAttendance({
      jobId: JOB,
      windows: WINDOWS,
      visits: [
        record(16, { arrival: { at: "2026-11-16T13:05:00.000Z", source: "lock", eventId: "e1" }, departure: { at: "2026-11-16T21:50:00.000Z", source: "done-pro-text", eventId: "e2", lockCheck: "matched", timeFrom: "lock", cameraCheck: "no-camera" }, minutes: 525 }),
        record(17),
        record(18),
      ],
      photos: [
        { id: "1", from: "pro", at: "2026-11-16T21:40:00.000Z", day: "2026-11-16" },
        { id: "2", from: "pro", at: "2026-11-16T21:41:00.000Z", day: "2026-11-16" },
        { id: "3", from: "cleaner", at: "2026-11-10T21:41:00.000Z" },
      ],
      days: [{ day: "2026-11-16", at: "2026-11-16T21:45:00.000Z", by: "pro-text" }],
      now: new Date("2026-11-17T15:00:00.000Z"),
    });
    expect(rows[0]).toEqual({
      day: "2026-11-16",
      from: W(16).from,
      until: W(16).until,
      status: "came",
      in: { at: "2026-11-16T13:05:00.000Z", by: "lock" },
      out: { at: "2026-11-16T21:50:00.000Z", by: "done-pro-text" },
      minutes: 525,
      done: { at: "2026-11-16T21:45:00.000Z", by: "pro-text" },
      photos: 2,
      lock: true,
    });
    expect(rows[1]!.status).toBe("open");
    expect(rows[1]!.photos).toBe(0);
    expect(rows[2]!.status).toBe("ahead");
  });

  it("is a no-show after the window with a connected lock and no one in, and not-known without a lock", () => {
    const after = new Date("2026-11-16T23:00:00.000Z");
    expect(crewAttendance({ jobId: JOB, windows: [W(16)], visits: [record(16)], photos: [], now: after })[0]!.status).toBe("no-show");
    expect(crewAttendance({ jobId: JOB, windows: [W(16)], visits: [record(16, { lock: false })], photos: [], now: after })[0]!.status).toBe("not-known");
    // Visit records off: nothing to read, so it can't be told.
    expect(crewAttendance({ jobId: JOB, windows: [W(16)], photos: [], now: after })[0]!.status).toBe("not-known");
  });

  it("counts a day the crew sent photos or DONE as came, even with no lock", () => {
    const after = new Date("2026-11-16T23:00:00.000Z");
    const photo = crewAttendance({ jobId: JOB, windows: [W(16)], photos: [{ id: "1", from: "pro", at: after.toISOString(), day: "2026-11-16" }], now: after });
    expect(photo[0]!.status).toBe("came");
    const done = crewAttendance({ jobId: JOB, windows: [W(16)], photos: [], days: [{ day: "2026-11-16", at: after.toISOString(), by: "pro-page" }], now: after });
    expect(done[0]!.status).toBe("came");
  });

  it("joins a day a stay cut in two into one row", () => {
    const split = [{ day: "2026-11-16", from: "2026-11-16T13:00:00.000Z", until: "2026-11-16T15:00:00.000Z" }, { day: "2026-11-16", from: "2026-11-16T18:00:00.000Z", until: "2026-11-16T22:00:00.000Z" }];
    const rows = crewAttendance({ jobId: JOB, windows: split, photos: [], now: new Date("2026-11-16T12:00:00.000Z") });
    expect(rows).toHaveLength(1);
    expect([rows[0]!.from, rows[0]!.until]).toEqual(["2026-11-16T13:00:00.000Z", "2026-11-16T22:00:00.000Z"]);
  });
});

describe("crewDayFor", () => {
  it("is today's workday, then the latest one started, and knows the last", () => {
    expect(crewDayFor(WINDOWS, new Date("2026-11-16T12:00:00.000Z"), "2026-11-16")).toEqual({ day: "2026-11-16", last: false });
    // Overnight after Monday (a Tuesday morning before the window): Tuesday is today.
    expect(crewDayFor(WINDOWS, new Date("2026-11-17T11:00:00.000Z"), "2026-11-17")).toEqual({ day: "2026-11-17", last: false });
    expect(crewDayFor(WINDOWS, new Date("2026-11-18T20:00:00.000Z"), "2026-11-18")).toEqual({ day: "2026-11-18", last: true });
    // The day after the last workday: still the last one.
    expect(crewDayFor(WINDOWS, new Date("2026-11-19T15:00:00.000Z"), "2026-11-19")).toEqual({ day: "2026-11-18", last: true });
    // A Saturday between two weeks of work: Friday's.
    const twoWeeks = [W(13), W(16)];
    expect(crewDayFor(twoWeeks, new Date("2026-11-14T15:00:00.000Z"), "2026-11-14")).toEqual({ day: "2026-11-13", last: false });
  });

  it("is undefined before the first workday", () => {
    expect(crewDayFor(WINDOWS, new Date("2026-11-15T15:00:00.000Z"), "2026-11-15")).toBeUndefined();
  });

  it("names the next workday", () => {
    expect(nextCrewDay(WINDOWS, "2026-11-16")).toBe("2026-11-17");
    expect(nextCrewDay(WINDOWS, "2026-11-18")).toBeUndefined();
  });
});
