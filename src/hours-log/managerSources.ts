import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DOOR_GRANTS_FILE } from "../hub/grants";
import { readDoorLocks } from "../locks/settings";
import { crewOf, doorEntries, type CrewRole } from "../manager/crew";
import { readManager } from "../manager/store";
import { readOversight } from "../oversight/store";
import { codeKey, type VisitEvent } from "../visits/events";
import { VISIT_EVENTS_DIR, VisitLog } from "../visits/store";
import type { RowFact } from "./fact";

/**
 * The house manager's log (#240): every entry on a manager's or crew member's own code, from the unlock to the next
 * lock from outside, in one log for the manager and their crew; and each urgent visit to an empty house, in the local
 * person's own helper log. Read from the visit log and the lock's code names, so the rows are always rebuilt and never
 * stored. No phone and no code in any field.
 */

export interface ManagerRecords {
  /** The manager's name, for the log's name. Absent when only crew are saved. */
  name?: string;
  /** The log's key: a hash of the manager's standing id (or of "crew" with no manager), never a phone. */
  log: `manager:${string}`;
  entries: { eventId: string; at: string; until?: string; device: string; member: { id: string; name: string; role: CrewRole } }[];
  /** Cleaning windows by visit, so an entry inside one is named as that turnover. */
  turnovers: { visit: string; from: string; until: string }[];
  urgent: { visitId: string; who: string; log: `helper:${string}`; entries: { eventId: string; at: string; until?: string }[]; reason?: string }[];
}

const hash = (salt: string, value: string) => createHmac("sha256", salt).update(value).digest("hex").slice(0, 10);

/** Each expected visit's code names, by its id: from the visit log's code names and any grant still on record. */
function visitCodeNames(root: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (id: string, codeName: string) => {
    const key = codeKey(codeName);
    const list = out.get(id) ?? [];
    if (!list.includes(key)) out.set(id, [...list, key]);
  };
  try {
    for (const [codeName, person] of Object.entries(new VisitLog(root).codeNames())) if (person.role === "visitor" && person.visitId) add(person.visitId, codeName);
  } catch {
    // Unreadable code names: the grants record below may still name some.
  }
  const path = join(root, DOOR_GRANTS_FILE);
  if (!existsSync(path)) return out;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { grants?: unknown };
    for (const grant of Array.isArray(raw.grants) ? raw.grants : []) {
      const { flow, jobId, codeName } = (grant ?? {}) as { flow?: unknown; jobId?: unknown; codeName?: unknown };
      if (flow !== "visit" || typeof jobId !== "string" || typeof codeName !== "string") continue;
      add(jobId, codeName);
    }
  } catch {
    // Unreadable: no urgent visit has an entry.
  }
  return out;
}

/** The manager's records from a property's folder. Undefined when there's no manager, crew or urgent visit. */
export function managerRecordsOf(root: string): ManagerRecords | undefined {
  if (!existsSync(join(root, VISIT_EVENTS_DIR))) return undefined;
  let events: VisitEvent[];
  try {
    events = new VisitLog(root).read();
  } catch {
    return undefined;
  }
  const crew = crewOf(root);
  const manager = crew.find((member) => member.role === "manager");
  let urgentLinks: ReturnType<typeof readManager>["urgent"] = [];
  try {
    urgentLinks = readManager(root).urgent ?? [];
  } catch {
    urgentLinks = [];
  }
  if (crew.length === 0 && urgentLinks.length === 0) return undefined;
  const salt = manager?.id ?? "crew";
  const entries = doorEntries(events, crew).flatMap((entry) => (entry.member ? [{ eventId: entry.eventId, at: entry.at, device: entry.device, member: entry.member, ...(entry.until ? { until: entry.until } : {}) }] : []));
  const turnovers = new Map<string, { visit: string; from: string; until: string; at: number }>();
  for (const event of events) {
    if (event.type !== "visit-window" || event.kind !== "cleaning") continue;
    const before = turnovers.get(event.visit);
    if (!before || Date.parse(event.at) >= before.at) turnovers.set(event.visit, { visit: event.visit, from: event.from, until: event.until, at: Date.parse(event.at) });
  }
  const codes = visitCodeNames(root);
  let visits: ReturnType<typeof readOversight>["visits"] = [];
  try {
    visits = readOversight(root).visits;
  } catch {
    visits = [];
  }
  const all = doorEntries(events, []);
  const entriesOn = (visitId: string) => {
    const names = new Set(codes.get(visitId) ?? []);
    const ids = new Set(events.flatMap((event) => (event.type === "lock" && event.action === "unlock" && event.codeName && names.has(codeKey(event.codeName)) ? [event.id] : [])));
    return all.filter((entry) => ids.has(entry.eventId));
  };
  // The manager's walk-throughs: expected visits saved with the manager's own phone, each with its own visit code.
  const managerPhone = (() => {
    try {
      return manager ? readDoorLocks(root).standing?.find((person) => person.id === manager.id)?.phone : undefined;
    } catch {
      return undefined;
    }
  })();
  if (manager && managerPhone) {
    for (const visit of visits) {
      // An urgent visit is the local person's own row, even when that's the manager.
      if (visit.phone !== managerPhone || visit.cancelledAt || urgentLinks.some((link) => link.visitId === visit.id)) continue;
      for (const entry of entriesOn(visit.id)) entries.push({ eventId: entry.eventId, at: entry.at, device: entry.device, member: { id: manager.id, name: manager.name, role: "manager" }, ...(entry.until ? { until: entry.until } : {}) });
    }
    entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  const urgent = urgentLinks.flatMap((link) => {
    const visit = visits.find((item) => item.id === link.visitId);
    if (!visit) return [];
    const mine = entriesOn(link.visitId).map((entry) => ({ eventId: entry.eventId, at: entry.at, ...(entry.until ? { until: entry.until } : {}) }));
    return [{ visitId: link.visitId, who: visit.who, log: `helper:${hash(salt, visit.phone ?? visit.id)}` as const, entries: mine, ...(link.reason ? { reason: link.reason } : {}) }];
  });
  return {
    ...(manager ? { name: manager.name } : {}),
    log: `manager:${hash("manager-log", salt)}`,
    entries,
    turnovers: [...turnovers.values()].map(({ visit, from, until }) => ({ visit, from, until })),
    urgent,
  };
}

const HOUR = 60 * 60_000;

/** The manager's log rows, and each urgent visit's, from `ManagerRecords`. */
export function managerFacts(manager: ManagerRecords | undefined, checkoutOf: (jobId: string) => string | undefined): RowFact[] {
  if (!manager) return [];
  const out: RowFact[] = [];
  for (const entry of manager.entries) {
    const at = Date.parse(entry.at);
    // An entry from an hour before a cleaning's window to its end is part of that turnover.
    const turnover = manager.turnovers.find((item) => at >= Date.parse(item.from) - HOUR && at <= Date.parse(item.until));
    const checkout = turnover ? checkoutOf(turnover.visit.split(":")[1] ?? "") : undefined;
    const who = entry.member.role === "manager" ? "the manager's" : `${entry.member.name}'s`;
    out.push({
      kind: "manager-visit",
      actor: entry.member.role,
      log: manager.log,
      participant: entry.member.name,
      at: entry.at,
      ...(entry.until ? { until: entry.until } : {}),
      task: turnover ? `Turnover cleaning${checkout ? ` after the ${checkout} checkout` : ""}` : entry.member.role === "manager" ? "Manager's visit" : "Crew visit",
      reference: `Lock entry ${entry.eventId} on ${who} own code at the ${entry.device}${entry.until ? ", to the next lock from outside" : ""}`,
      onSite: true,
      timing: "measured",
      ...(entry.until ? {} : { needs: "No lock from outside after this entry. Add the time they left." }),
    });
  }
  for (const visit of manager.urgent) {
    for (const entry of visit.entries) {
      out.push({
        kind: "urgent-visit",
        actor: "helper",
        log: visit.log,
        participant: visit.who,
        at: entry.at,
        ...(entry.until ? { until: entry.until } : {}),
        task: visit.reason ? `Urgent visit: ${visit.reason}` : "Urgent visit to the empty house",
        reference: `Expected visit ${visit.visitId}, lock entry ${entry.eventId} on their own visit code${entry.until ? ", to the next lock from outside" : ""}`,
        onSite: true,
        timing: "measured",
        ...(entry.until ? {} : { needs: "No lock from outside after this entry. Add the time they left." }),
      });
    }
  }
  return out;
}
