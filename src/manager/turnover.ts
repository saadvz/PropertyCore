import { localDateOf } from "../core/timezone";
import type { VisitRecord } from "../visits/derive";
import type { DoorEntry } from "./crew";
import type { TurnoverStandard } from "./standard";

/**
 * The turnover check (#240): each cleaning's visit record (#237) set against the host's turnover standard, with every
 * entry during it logged to a named crew member and their time on site. Pure: the same records always give the same
 * checks, and a new standard is a new check, never a rewrite.
 *
 * A turnover closes on the crew's exit after their confirmation: DONE, then a lock from outside. Until then it is open,
 * and once its window is over it closes as it stands.
 */

const MINUTE = 60_000;
/** An entry this long before the cleaning's window still belongs to it, as visit records count arrivals (#237). */
const EARLY_MS = 60 * MINUTE;

export type Rule = "arrived" | "time-on-site" | "done-with-photos" | "out-before-check-in" | "named-entries" | "locked-at-exit";

export interface RuleResult {
  rule: Rule;
  ok: boolean;
  /** Plain words for the host, with times in the property's zone. Never a code or a phone. */
  detail: string;
}

export interface CrewOnSite {
  memberId: string;
  name: string;
  role: "manager" | "crew";
  arrivedAt: string;
  /** Their exit: the lock from outside after their entry, else the turnover's own end. */
  leftAt?: string;
  minutes?: number;
}

export interface TurnoverCheck {
  /** The visit record's id, "cleaning:<jobId>". */
  visit: string;
  jobId: string;
  /** The cleaning's day at the property. */
  date: string;
  window: VisitRecord["window"];
  status: "open" | "met" | "missed";
  /** How it closed: the crew's exit after DONE, or its window ended first. Absent while open. */
  closedBy?: "exit" | "window-end";
  /** Each named person on site, in the order they came in. */
  crew: CrewOnSite[];
  /** Entries during it on a code that's no crew member's own (a shared code, the cleaner's per-visit code). */
  unnamed: { eventId: string; at: string; device: string }[];
  arrivedAt?: string;
  leftAt?: string;
  /** First entry to exit. */
  minutes?: number;
  photos: number;
  results: RuleResult[];
  /** The standard's name it was checked against. */
  standard: string;
}

export interface TurnoverInput {
  visit: VisitRecord;
  entries: readonly DoorEntry[];
  /** Photos the cleaner sent with the cleaning. */
  photos: number;
  standard: TurnoverStandard;
  timeZone: string;
  now: Date;
}

const ms = (iso: string) => Date.parse(iso);
const minutesBetween = (from: string, until: string) => Math.max(0, Math.round((ms(until) - ms(from)) / MINUTE));

function clock(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(new Date(iso));
}

function localDate(iso: string, timeZone: string): string {
  const d = localDateOf(new Date(iso), timeZone);
  return `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
}

/** One cleaning's turnover check. Undefined for a visit that isn't a cleaning. */
export function checkTurnover(input: TurnoverInput): TurnoverCheck | undefined {
  const { visit, standard, timeZone } = input;
  if (visit.kind !== "cleaning") return undefined;
  const now = input.now.getTime();
  const departure = visit.departure;
  const exited = Boolean(departure && departure.lockCheck === "matched");
  const over = now > ms(visit.window.until);
  const closed = exited || over;
  // The turnover's span: from an hour before its window to the exit, else the window's end (or now, while open).
  const spanFrom = ms(visit.window.from) - EARLY_MS;
  const spanUntil = departure ? ms(departure.at) : Math.min(ms(visit.window.until), now);
  const inside = input.entries.filter((entry) => ms(entry.at) >= spanFrom && ms(entry.at) <= spanUntil);

  const crew: CrewOnSite[] = [];
  for (const entry of inside) {
    if (!entry.member || crew.some((person) => person.memberId === entry.member!.id)) continue;
    const own = inside.filter((other) => other.member?.id === entry.member!.id);
    const lastExit = own.map((other) => other.until).filter((until): until is string => Boolean(until) && ms(until!) <= spanUntil + EARLY_MS).sort().at(-1);
    const leftAt = lastExit ?? departure?.at;
    crew.push({ memberId: entry.member.id, name: entry.member.name, role: entry.member.role, arrivedAt: entry.at, ...(leftAt ? { leftAt, minutes: minutesBetween(entry.at, leftAt) } : {}) });
  }
  const unnamed = inside.filter((entry) => !entry.member).map((entry) => ({ eventId: entry.eventId, at: entry.at, device: entry.device }));

  const arrivedAt = inside[0]?.at ?? visit.arrival?.at;
  const leftAt = departure?.at;
  const minutes = arrivedAt && leftAt ? minutesBetween(arrivedAt, leftAt) : undefined;
  const results: RuleResult[] = [];
  const t = (iso: string) => clock(iso, timeZone);

  const latest = ms(visit.window.expectedAt) + standard.arriveWithinMinutes * MINUTE;
  results.push(
    arrivedAt
      ? { rule: "arrived", ok: ms(arrivedAt) <= latest, detail: ms(arrivedAt) <= latest ? `In at ${t(arrivedAt)}, by ${t(new Date(latest).toISOString())}.` : `In at ${t(arrivedAt)}, after ${t(new Date(latest).toISOString())}.` }
      : { rule: "arrived", ok: false, detail: closed || now > latest ? `Nobody came in by ${t(new Date(latest).toISOString())}.` : `Not in yet. Due by ${t(new Date(latest).toISOString())}.` },
  );
  results.push(
    minutes !== undefined
      ? { rule: "time-on-site", ok: minutes >= standard.minMinutesOnSite, detail: `${minutes} minutes on site${minutes >= standard.minMinutesOnSite ? "" : `, under ${standard.minMinutesOnSite}`}.` }
      : { rule: "time-on-site", ok: false, detail: arrivedAt ? "No exit yet, so the time on site isn't known." : "Nobody on site." },
  );
  const doneAt = departure?.doneAt ?? (departure && departure.source !== "lock" ? departure.at : undefined);
  results.push(
    doneAt
      ? { rule: "done-with-photos", ok: input.photos >= standard.minPhotos, detail: `DONE at ${t(doneAt)} with ${input.photos} photo${input.photos === 1 ? "" : "s"}${input.photos >= standard.minPhotos ? "" : `, under ${standard.minPhotos}`}.` }
      : { rule: "done-with-photos", ok: false, detail: "No DONE yet." },
  );
  if (visit.window.checkIn) {
    const outBy = ms(visit.window.checkIn) - standard.outBeforeCheckInMinutes * MINUTE;
    results.push(
      leftAt
        ? { rule: "out-before-check-in", ok: ms(leftAt) <= outBy, detail: `Out at ${t(leftAt)}${ms(leftAt) <= outBy ? `, by ${t(new Date(outBy).toISOString())}` : `, after ${t(new Date(outBy).toISOString())}`}, before the ${t(visit.window.checkIn)} check-in.` }
        : { rule: "out-before-check-in", ok: false, detail: `Not out yet. Due out by ${t(new Date(outBy).toISOString())}.` },
    );
  }
  if (standard.namedEntries) {
    results.push(
      inside.length === 0
        ? { rule: "named-entries", ok: false, detail: "No entry on any door during the turnover." }
        : unnamed.length === 0
          ? { rule: "named-entries", ok: true, detail: `Every entry was on a crew member's own code: ${crew.map((person) => person.name).join(", ")}.` }
          : { rule: "named-entries", ok: false, detail: `${unnamed.length} entr${unnamed.length === 1 ? "y was" : "ies were"} on a code that isn't one person's (${unnamed.map((entry) => t(entry.at)).join(", ")}).` },
    );
  }
  if (standard.lockedAtExit) {
    results.push(
      departure?.lockCheck === "matched"
        ? { rule: "locked-at-exit", ok: true, detail: `Locked from outside at ${t(departure.at)}.` }
        : { rule: "locked-at-exit", ok: false, detail: departure ? "No lock from outside after DONE." : "Not locked up yet." },
    );
  }
  const met = results.every((result) => result.ok);
  return {
    visit: visit.id,
    jobId: visit.id.split(":")[1] ?? "",
    date: localDate(visit.window.from, timeZone),
    window: visit.window,
    status: !closed ? "open" : met ? "met" : "missed",
    ...(closed ? { closedBy: exited ? ("exit" as const) : ("window-end" as const) } : {}),
    crew,
    unnamed,
    ...(arrivedAt ? { arrivedAt } : {}),
    ...(leftAt ? { leftAt } : {}),
    ...(minutes !== undefined ? { minutes } : {}),
    photos: input.photos,
    results,
    standard: standard.name,
  };
}

export interface TurnoverSummary {
  turnovers: number;
  met: number;
  missed: number;
  open: number;
  /** Closed turnovers whose every entry was logged to a named crew member, with time on site for each. */
  allNamed: number;
  /** Minutes on site per crew member over the turnovers, by name. */
  minutesByPerson: Record<string, number>;
}

export function summarize(checks: readonly TurnoverCheck[]): TurnoverSummary {
  const minutesByPerson: Record<string, number> = {};
  for (const check of checks) for (const person of check.crew) minutesByPerson[person.name] = (minutesByPerson[person.name] ?? 0) + (person.minutes ?? 0);
  return {
    turnovers: checks.length,
    met: checks.filter((check) => check.status === "met").length,
    missed: checks.filter((check) => check.status === "missed").length,
    open: checks.filter((check) => check.status === "open").length,
    allNamed: checks.filter((check) => check.status !== "open" && check.crew.length > 0 && check.unnamed.length === 0 && check.crew.every((person) => person.minutes !== undefined)).length,
    minutesByPerson,
  };
}
