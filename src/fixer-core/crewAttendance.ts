import type { ArrivalSource, DepartureSource, VisitRecord } from "../visits/derive.js";
import { crewVisit } from "../visits/events.js";
import type { CrewWindow } from "./crewDays.js";
import type { PhotoRef } from "./store.js";

/**
 * Each crew day's attendance on a multi-day job (#243). Pure: the desk passes the crew's workday windows, the visit
 * records derived from the visit log (#237), the job's photos and the days the crew said DONE. One row per workday.
 */

/** A crew keeps up to this many photos per workday. */
export const CREW_DAY_PHOTOS = 10;
/** And at most this many for the whole job. */
export const MAX_CREW_PHOTOS = 200;
/** The end-of-day note comes this long after a workday's window ends: a lock from outside up to an hour after still counts. */
export const CREW_DAY_NOTE_MS = 60 * 60_000;
/** And only within this long of the window's end, so a late restart doesn't bring up old days. */
export const CREW_DAY_NOTE_UNTIL_MS = 24 * 60 * 60_000;

/** A workday the crew said they were done with: their text or the visit page, or the host or agent passing it on. */
export interface CrewDayDone {
  day: string;
  at: string;
  by: "pro-text" | "pro-page" | "agent" | "host";
}

/**
 * - `ahead`: the workday hasn't started.
 * - `open`: it's under way and nobody came in yet.
 * - `came`: the crew came: an arrival, a departure, a DONE or a photo that day.
 * - `no-show`: it's over and a connected lock saw no one.
 * - `not-known`: it's over, there's no connected lock, and nothing came from the crew.
 */
export type CrewDayStatus = "ahead" | "open" | "came" | "no-show" | "not-known";

export interface CrewDay {
  day: string;
  from: string;
  until: string;
  status: CrewDayStatus;
  in?: { at: string; by: ArrivalSource };
  out?: { at: string; by: DepartureSource };
  minutes?: number;
  done?: { at: string; by: CrewDayDone["by"] };
  photos: number;
  /** The property's lock was connected for the day, so a missing arrival means no one came in. */
  lock: boolean;
}

export interface AttendanceInput {
  jobId: string;
  windows: readonly CrewWindow[];
  /** The derived records; only this job's crew days are read. Leave out (or empty) when visit records are off. */
  visits?: readonly VisitRecord[];
  photos: readonly PhotoRef[];
  days?: readonly CrewDayDone[];
  now: Date;
}

/** One row per workday, first to last. A day a stay cut in two is one row, from its first piece's start to its last's end. */
export function crewAttendance(input: AttendanceInput): CrewDay[] {
  const now = input.now.getTime();
  const byDay = new Map<string, { from: string; until: string }>();
  for (const w of input.windows) {
    const seen = byDay.get(w.day);
    byDay.set(w.day, seen ? { from: seen.from < w.from ? seen.from : w.from, until: seen.until > w.until ? seen.until : w.until } : { from: w.from, until: w.until });
  }
  const rows: CrewDay[] = [];
  for (const [day, span] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
    const record = input.visits?.find((visit) => visit.id === crewVisit(input.jobId, day));
    const photos = input.photos.filter((photo) => photo.from === "pro" && photo.day === day).length;
    const done = input.days?.find((entry) => entry.day === day);
    const lock = record?.lock === true;
    const came = Boolean(record?.arrival || record?.departure || done || photos > 0);
    const status: CrewDayStatus = came ? "came" : now < Date.parse(span.from) ? "ahead" : now < Date.parse(span.until) ? "open" : lock ? "no-show" : "not-known";
    rows.push({
      day,
      from: span.from,
      until: span.until,
      status,
      ...(record?.arrival ? { in: { at: record.arrival.at, by: record.arrival.source } } : {}),
      ...(record?.departure ? { out: { at: record.departure.at, by: record.departure.source } } : {}),
      ...(record?.minutes !== undefined ? { minutes: record.minutes } : {}),
      ...(done ? { done: { at: done.at, by: done.by } } : {}),
      photos,
      lock,
    });
  }
  return rows;
}

/** The workday a crew's DONE or photo is for: today's, else the latest one that has started. Undefined before the first. */
export function crewDayFor(windows: readonly CrewWindow[], now: Date, todayYmd: string): { day: string; last: boolean } | undefined {
  const days = [...new Set(windows.map((w) => w.day))].sort();
  const t = now.getTime();
  const day = days.includes(todayYmd) ? todayYmd : [...days].reverse().find((d) => windows.some((w) => w.day === d && Date.parse(w.from) <= t));
  if (!day) return undefined;
  return { day, last: !days.some((d) => d > day) };
}

/** The workday after `day`, if any. */
export function nextCrewDay(windows: readonly CrewWindow[], day: string): string | undefined {
  return [...new Set(windows.map((w) => w.day))].sort().find((d) => d > day);
}
