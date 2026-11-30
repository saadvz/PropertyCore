import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DOOR_GRANTS_FILE } from "../hub/grants";
import { readDoorLocks, type StandingPerson } from "../locks/settings";
import { codeKey, type LockEvent, type VisitEvent } from "../visits/events";
import { VisitLog } from "../visits/store";

/**
 * The manager and their crew (#240): people the host named with a standing code of role "manager" or "crew" (#180's
 * standing codes, door-locks.json). Each has their own code, so each entry on it is logged to them by name. Their codes
 * are found by the name each carries on the lock, never by the code: the visit log's code names (visit-codes.json, which
 * keep each standing id after the grant is pruned), and the grants record while a grant is still there. Read only.
 */

export type CrewRole = "manager" | "crew";

export interface CrewMember {
  /** The standing person's id. */
  id: string;
  name: string;
  role: CrewRole;
  /** Every name their code carried on the lock, as `codeKey` gives it, so an entry from before a re-issue still counts. */
  codes: string[];
  removedAt?: string;
}

const isCrewRole = (role: unknown): role is CrewRole => role === "manager" || role === "crew";

/** The names of each person's standing codes, keyed by the person's id. */
function codeNamesByPerson(root: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (id: string, codeName: string) => {
    const list = out.get(id) ?? [];
    const key = codeKey(codeName);
    if (!list.includes(key)) list.push(key);
    out.set(id, list);
  };
  try {
    for (const [codeName, person] of Object.entries(new VisitLog(root).codeNames())) if (person.role === "shared" && person.standingId) add(person.standingId, codeName);
  } catch {
    // Unreadable code names: the grants record below may still name some.
  }
  const path = join(root, DOOR_GRANTS_FILE);
  if (!existsSync(path)) return out;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { grants?: unknown };
    for (const grant of Array.isArray(raw.grants) ? raw.grants : []) {
      if (!grant || typeof grant !== "object") continue;
      const { flow, jobId, codeName } = grant as { flow?: unknown; jobId?: unknown; codeName?: unknown };
      if (flow !== "standing" || typeof jobId !== "string" || typeof codeName !== "string" || !codeName.trim()) continue;
      add(jobId, codeName);
    }
  } catch {
    // An unreadable grants record names no one: every entry stays unnamed.
  }
  return out;
}

/** The manager and crew at a property, removed ones too (their past entries stay theirs). */
export function crewOf(root: string): CrewMember[] {
  let standing: StandingPerson[] = [];
  try {
    standing = readDoorLocks(root).standing ?? [];
  } catch {
    return [];
  }
  const codes = codeNamesByPerson(root);
  return standing
    .filter((person) => isCrewRole(person.role))
    .map((person) => ({ id: person.id, name: person.name, role: person.role as CrewRole, codes: codes.get(person.id) ?? [], ...(person.removedAt ? { removedAt: person.removedAt } : {}) }));
}

/** One entry on a crew member's own code, with when they left: the next lock from outside on any door, within 12 hours. */
export interface CrewEntry {
  eventId: string;
  at: string;
  device: string;
  member: { id: string; name: string; role: CrewRole };
  /** The next lock from outside after it. Absent while none has come. */
  until?: string;
}

/** Any unlock in the log, named to a crew member or not. Never a code. */
export interface DoorEntry {
  eventId: string;
  at: string;
  device: string;
  member?: CrewEntry["member"];
  until?: string;
}

const EXIT_WINDOW_MS = 12 * 60 * 60_000;

/** Every unlock in the log, oldest first, named when its code is a crew member's, each with its next lock from outside. */
export function doorEntries(events: readonly VisitEvent[], crew: readonly CrewMember[]): DoorEntry[] {
  const byCode = new Map<string, CrewEntry["member"]>();
  for (const member of crew) for (const code of member.codes) byCode.set(code, { id: member.id, name: member.name, role: member.role });
  const locks = events.filter((event): event is LockEvent => event.type === "lock").sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const out: DoorEntry[] = [];
  for (const event of locks) {
    if (event.action !== "unlock") continue;
    const start = Date.parse(event.at);
    const exit = locks.find((other) => other.action === "lock" && other.side === "outside" && Date.parse(other.at) > start && Date.parse(other.at) - start <= EXIT_WINDOW_MS);
    const member = event.codeName ? byCode.get(codeKey(event.codeName)) : undefined;
    out.push({ eventId: event.id, at: event.at, device: event.device, ...(member ? { member } : {}), ...(exit ? { until: exit.at } : {}) });
  }
  return out;
}

/** The entries on crew members' own codes. */
export function crewEntries(events: readonly VisitEvent[], crew: readonly CrewMember[]): CrewEntry[] {
  return doorEntries(events, crew).flatMap((entry) => (entry.member ? [{ ...entry, member: entry.member }] : []));
}

/** A crew member's code opens this long before a cleaning's window, as a cleaner's arrival is counted (#237). */
export const CREW_EARLY_MS = 60 * 60_000;

/**
 * Where a crew member's own code works now (#240): the cleaning window open now, else the next one, from an hour
 * before it to its end. With no cleaning ahead, the last one, already over, so the code is kept off the lock with the
 * same digits until the next turnover. Undefined when the property has never had a cleaning window.
 */
export function turnoverCodeWindow(events: readonly VisitEvent[], now: Date): { from: string; until: string } | undefined {
  const latest = new Map<string, { from: number; until: number; at: number }>();
  const cancelled = new Map<string, number>();
  for (const event of events) {
    if (event.type === "visit-window" && event.kind === "cleaning") {
      const at = Date.parse(event.at);
      const before = latest.get(event.visit);
      if (!before || at >= before.at) latest.set(event.visit, { from: Date.parse(event.from) - CREW_EARLY_MS, until: Date.parse(event.until), at });
    }
    if (event.type === "visit-cancelled") cancelled.set(event.visit, Math.max(cancelled.get(event.visit) ?? 0, Date.parse(event.at)));
  }
  const windows = [...latest.entries()].filter(([visit, w]) => !((cancelled.get(visit) ?? -Infinity) >= w.at)).map(([, w]) => w).sort((a, b) => a.from - b.from);
  if (windows.length === 0) return undefined;
  const at = now.getTime();
  const pick = windows.find((w) => w.from <= at && at < w.until) ?? windows.find((w) => w.from > at) ?? windows.at(-1)!;
  return { from: new Date(pick.from).toISOString(), until: new Date(pick.until).toISOString() };
}
