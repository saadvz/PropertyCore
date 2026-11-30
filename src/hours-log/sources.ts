import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dollarsText, type PayRecord } from "../cleaner-core/payments";
import { FIXER_FILE, readFixer, type FixerFile } from "../fixer-core/store";
import { readHubFile, type Stay } from "../hub/store";
import { deliveryKey, effectiveSeen, isNoticeId, noticeOrders, PACKAGES_FILE, readPackages, type PackagesFile } from "../package-arrivals/store";
import { CARRIER_NAMES } from "../package-arrivals/carrierEmail";
import { readSupply, SUPPLY_FILE, type SupplyFile } from "../supply-core/store";
import { buildVisits, type VisitRecord } from "../visits/derive";
import { codePerson, type CodeNames, type LockConnectionEvent, type LockEvent } from "../visits/events";
import { VISIT_EVENTS_DIR, VisitLog } from "../visits/store";
import type { RowKind } from "./codes";
import type { RowFact } from "./fact";
import { hostRecordRows, hostStepRows, readHostRecords, type HostRecords } from "./hostSources";
import { managerFacts, managerRecordsOf, type ManagerRecords } from "./managerSources";
import { CURRENT_RULES, routeFact, type OwnerRules } from "./ownerRules";

export type { RowFact } from "./fact";

/**
 * Where the hours log's rows come from (#238): the records Property Core already keeps in a property's
 * folder. Each source is a pure function of those records, so the rows can always be rebuilt. Nothing
 * here writes a file or texts anyone.
 */

/** The fields of a Cleaner Core job the log reads. The engine keeps more. */
export interface CleaningJob {
  id: string;
  checkoutDate: string;
  canceled?: boolean;
  declined?: boolean;
  done?: boolean;
  arrivalAt?: string;
  startedAt?: string;
  doneAt?: string;
  /** A cleaning the host moved to another day (move_cleaning). Its row names the day it moved to. */
  cleanOn?: { date: string; minutes: number };
}

/** A cleaning row's task: the checkout it follows, and the day it was moved to when the host moved it. */
function cleaningTask(job: CleaningJob): string {
  const moved = job.cleanOn && typeof job.cleanOn.date === "string" && job.cleanOn.date !== job.checkoutDate ? `, moved to ${job.cleanOn.date}` : "";
  return `Turnover cleaning after the ${job.checkoutDate} checkout${moved}`;
}

/** A time the host gave for a cleaning, in chat. */
export interface HostTime {
  jobId: string;
  field: "checkout" | "checkin";
  version: number;
  at?: string;
  /** The checkout it was given for, on a time a moved date cleared. Else the job's own. */
  checkoutDate?: string;
}

/** Everything in a property's folder the log reads. A missing record is empty. */
export interface PropertyRecords {
  propertyName?: string;
  timeZone?: string;
  stays: Stay[];
  cleanerName?: string;
  /** What the group calls the host, else the business name: the owner's name until the host sets one. */
  hostName?: string;
  cleaningJobs: CleaningJob[];
  hostTimes: HostTime[];
  pay: Record<string, PayRecord>;
  fixer?: FixerFile;
  supply?: SupplyFile;
  packages?: PackagesFile;
  /** Unlocks with the host's own standing code (#180), with the next lock from outside when the lock reported one. Never a code. */
  ownerEntries?: { eventId: string; at: string; until?: string; device: string }[];
  /** Visit records (#237), when the property has a visit log. Absent keeps every row as it was. */
  visits?: VisitRecord[];
  /** The host's own steps in the newer features (#18). Absent gives none of their rows. */
  host?: HostRecords;
  /**
   * The visit log's lock lines, for the month's lock check (#238): unlocks, locks and connection changes,
   * with each code's person by the lock's name for it. Never a code. Absent when the property has no visit log.
   */
  lockLog?: { events: (LockEvent | LockConnectionEvent)[]; codeNames: CodeNames };
  /** The property's usual check-in and checkout times, `HH:MM`, when saved. */
  usualTimes?: { checkIn?: string; checkout?: string };
  /** The house manager's and crew's entries, and urgent visits (#240). Absent gives none of their rows. */
  manager?: ManagerRecords;
}

export type RowSource = (records: PropertyRecords) => RowFact[];

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The engine's own slice for this property: a file of several tenants, or the flat one-tenant shape. */
function engineSlice(root: string, tenantId: string | undefined): Record<string, unknown> | undefined {
  const file = readJson(join(root, "cleaner-job", "cleaner-core.json"));
  if (!file) return undefined;
  const tenants = file.tenants as Record<string, Record<string, unknown>> | undefined;
  if (tenants && typeof tenants === "object") return tenantId ? tenants[tenantId] : undefined;
  if (typeof file.tenantId === "string" && tenantId && file.tenantId !== tenantId) return undefined;
  return file;
}

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** Reads the property folder's records. Never throws on a missing or unreadable file: that record is empty. */
export function readRecords(root: string, options: { cameras?: boolean; now?: Date } = {}): PropertyRecords {
  const hub = (() => {
    try {
      return readHubFile(root);
    } catch {
      return undefined;
    }
  })();
  const live = readJson(join(root, "cleaner-live.json")) ?? {};
  const slice = engineSlice(root, typeof live.propertyId === "string" ? live.propertyId : undefined) ?? {};
  const str = (value: unknown) => (typeof value === "string" && value.trim() ? value : undefined);
  const safe = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch {
      return undefined;
    }
  };
  const property = hub?.property ?? {};
  const propertyName = str(property.nickname) ?? str(property.address);
  const cleanerName = str(live.cleanerName);
  const hostName = str(live.hostName) ?? str(live.business);
  const fixer = existsSync(join(root, FIXER_FILE)) ? safe(() => readFixer(root)) : undefined;
  const supply = existsSync(join(root, SUPPLY_FILE)) ? safe(() => readSupply(root)) : undefined;
  const packages = existsSync(join(root, PACKAGES_FILE)) ? safe(() => readPackages(root)) : undefined;
  // Measured times only change a row's start and end, never what's flagged; the desk still passes its own clock.
  const visitLog = property.timeZone && existsSync(join(root, VISIT_EVENTS_DIR)) ? new VisitLog(root) : undefined;
  const visits = visitLog ? safe(() => buildVisits(visitLog.read(), { timeZone: property.timeZone!, codeNames: visitLog.codeNames(), now: options.now ?? new Date(), cameras: options.cameras === true }).visits) : undefined;
  return {
    ...(propertyName ? { propertyName } : {}),
    ...(property.timeZone ? { timeZone: property.timeZone } : {}),
    stays: hub?.stays ?? [],
    ...(cleanerName ? { cleanerName } : {}),
    ...(hostName ? { hostName } : {}),
    cleaningJobs: list<CleaningJob>(slice.jobs),
    // The times a moved date cleared are still the host's: the engine keeps them for this log.
    hostTimes: [...list<HostTime>(slice.hostFacts), ...list<HostTime>(slice.clearedHostFacts)],
    pay: live.pay && typeof live.pay === "object" ? (live.pay as Record<string, PayRecord>) : {},
    ...(fixer ? { fixer } : {}),
    ...(supply ? { supply } : {}),
    ...(packages ? { packages } : {}),
    ...(visits ? { visits } : {}),
    ...ownerEntriesOf(root, safe),
    ...lockLogOf(root, safe),
    ...(property.checkInTime || property.checkoutTime ? { usualTimes: { ...(property.checkInTime ? { checkIn: property.checkInTime } : {}), ...(property.checkoutTime ? { checkout: property.checkoutTime } : {}) } } : {}),
    host: readHostRecords(root),
    ...((manager) => (manager ? { manager } : {}))(safe(() => managerRecordsOf(root))),
  };
}

/** The visit log's lock and lock-connection lines, and whose each code is (#238). */
function lockLogOf(root: string, safe: <T>(read: () => T) => T | undefined): { lockLog?: PropertyRecords["lockLog"] } {
  if (!existsSync(join(root, VISIT_EVENTS_DIR))) return {};
  const log = new VisitLog(root);
  const events = (safe(() => log.read()) ?? []).flatMap((event) => (event.type === "lock" || event.type === "lock-connection" ? [event] : []));
  if (events.length === 0) return {};
  return { lockLog: { events, codeNames: safe(() => log.codeNames()) ?? {} } };
}

/** How long after an owner's entry a lock from outside counts as them leaving. */
const OWNER_EXIT_WINDOW_MS = 12 * 60 * 60_000;

/**
 * The host's own entries on their standing code (#180): each unlock in the visit log whose code is the
 * host's (`visit-codes.json`), and the first lock from outside on any door within 12 hours after it.
 */
function ownerEntriesOf(root: string, safe: <T>(read: () => T) => T | undefined): { ownerEntries?: PropertyRecords["ownerEntries"] } {
  if (!existsSync(join(root, VISIT_EVENTS_DIR))) return {};
  const log = new VisitLog(root);
  const names = safe(() => log.codeNames()) ?? {};
  if (!Object.values(names).some((person) => person.role === "host")) return {};
  const locks = (safe(() => log.read()) ?? []).flatMap((event) => (event.type === "lock" ? [event] : [])).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const entries: NonNullable<PropertyRecords["ownerEntries"]> = [];
  for (const event of locks) {
    if (event.action !== "unlock" || codePerson(names, event.codeName)?.role !== "host") continue;
    const start = Date.parse(event.at);
    const exit = locks.find((other) => other.action === "lock" && other.side === "outside" && Date.parse(other.at) > start && Date.parse(other.at) - start <= OWNER_EXIT_WINDOW_MS);
    entries.push({ eventId: event.id, at: event.at, ...(exit ? { until: exit.at } : {}), device: event.device });
  }
  return entries.length > 0 ? { ownerEntries: entries } : {};
}

/** A visit's measured span, when visit records (#237) have both an arrival and a departure for it. */
function measuredVisit(records: PropertyRecords, visitId: string, needsLock: boolean): VisitRecord | undefined {
  const visit = records.visits?.find((entry) => entry.id === visitId);
  if (!visit?.arrival || !visit.departure || visit.minutes === undefined) return undefined;
  if (needsLock && !(visit.lock && (visit.arrival.source === "lock" || visit.arrival.source === "lock-unnamed"))) return undefined;
  return visit;
}

/** How a measured visit's times were found, for the row's reference. */
function measuredHow(visit: VisitRecord): string {
  const departure = visit.departure!;
  const check = departure.lockCheck === "matched" ? ", checked against the lock" : departure.timeFrom === "camera" && departure.camera ? `, time from the ${departure.camera.device} camera` : "";
  return `arrival from ${visit.arrival!.source}, departure from ${departure.source}${check}`;
}

const checkoutOf = (records: PropertyRecords, jobId: string) => records.cleaningJobs.find((job) => job.id === jobId)?.checkoutDate;

/** Cleaner Core: each finished cleaning in the cleaner's log, and the host's own times and pay marks. */
export const cleanerRows: RowSource = (records) => {
  const out: RowFact[] = [];
  const cleaner = records.cleanerName ?? "Cleaner";
  for (const job of records.cleaningJobs) {
    if (!job.done || job.canceled || job.declined || !job.doneAt) continue;
    // With a connected lock, the visit record's arrival and departure (#237).
    const measured = measuredVisit(records, `cleaning:${job.id}`, true);
    if (measured) {
      out.push({
        kind: "cleaning",
        actor: "cleaner",
        log: "cleaner",
        participant: cleaner,
        at: measured.arrival!.at,
        until: measured.departure!.at,
        task: cleaningTask(job),
        reference: `Cleaner Core job ${job.id}, ${measuredHow(measured)}`,
        onSite: true,
        timing: "measured",
      });
      continue;
    }
    const start = job.startedAt ?? job.arrivalAt;
    const needs = job.startedAt ? undefined : start ? "No START text, so the cleaning starts at the arrival time saved for it." : "No START text or arrival time, so the cleaning has no hours.";
    out.push({
      kind: "cleaning",
      actor: "cleaner",
      log: "cleaner",
      participant: cleaner,
      at: start ?? job.doneAt,
      ...(start ? { until: job.doneAt } : {}),
      task: cleaningTask(job),
      reference: `Cleaner Core job ${job.id}`,
      onSite: true,
      timing: job.startedAt ? "measured" : "scheduled",
      ...(needs ? { needs } : {}),
    });
  }
  for (const time of records.hostTimes) {
    if (!time.at) continue;
    const checkout = time.checkoutDate ?? checkoutOf(records, time.jobId);
    out.push({
      kind: "confirm-times",
      actor: "host",
      log: "owner",
      participant: "",
      at: time.at,
      task: `Gave the cleaner's ${time.field === "checkout" ? "checkout" : "next check-in"} time${checkout ? ` for the ${checkout} checkout` : ""}`,
      reference: `Cleaner Core job ${time.jobId}, host time ${time.field} v${time.version}`,
      onSite: false,
      timing: "rule",
    });
  }
  for (const [jobId, pay] of Object.entries(records.pay)) {
    if (!pay?.paidAt) continue;
    const checkout = checkoutOf(records, jobId);
    const what = `${dollarsText(pay.amountCents)}${checkout ? ` for the ${checkout} cleaning` : ""}${pay.how ? ` (${pay.how === "venmo" ? "Venmo" : "other"})` : ""}`;
    // Only the landlord's own pay mark is the host's. One taken from a receipt email, or one that doesn't
    // say, is the system's record.
    const system = pay.confirmedBy !== "landlord";
    out.push({
      kind: system ? "record-payment" : "pay-cleaner",
      actor: system ? "system" : "host",
      log: system ? "property-core" : "owner",
      participant: system ? "Property Core" : "",
      at: pay.paidAt,
      task: system ? `Recorded the cleaner's pay of ${what}${pay.confirmedBy === "receipt-email" ? " from a receipt email" : ""}` : `Paid the cleaner ${what}`,
      reference: `Cleaner Core job ${jobId}, pay record`,
      onSite: false,
      timing: system ? "system" : "rule",
    });
  }
  return out;
};

/** Fixer Core: each finished visit in the pro's own log, and each of the host's approvals. */
export const fixerRows: RowSource = (records) => {
  const file = records.fixer;
  if (!file) return [];
  const out: RowFact[] = [];
  const proName = (id: string) => file.pros.find((pro) => pro.id === id)?.name ?? "A pro";
  for (const job of file.jobs) {
    const ref = `Fixer Core job ${job.id}`;
    const repair = `${job.trade} repair: ${job.what}`;
    const host = (kind: RowFact["kind"], at: string | undefined, task: string) => {
      if (at) out.push({ kind, actor: "host", log: "owner", participant: "", at, task, reference: ref, onSite: false, timing: "rule" });
    };
    // A routine vendor's visit under a standing yes (#237) carries that one yes as its go and booking yes: the host
    // didn't approve this visit, so neither is a row of theirs here.
    const standing = Boolean(job.standingYes);
    if (!standing) host("approve-repair", job.hostGo?.at, `Approved the ${repair}`);
    if (job.quotePick) host("pick-quote", job.quotePick.at, `Picked ${proName(job.quotePick.proId)}'s quote for the ${repair}`);
    const booking = job.booking;
    if (booking) {
      if (!standing) host("approve-booking", booking.hostYes?.at, `Approved ${proName(booking.proId)}'s booking for the ${repair}`);
      if (booking.revisedQuote) host("approve-price", booking.revisedQuote.hostYes?.at, `Approved the new price of ${dollarsText(booking.revisedQuote.cents)} for the ${repair}`);
    }
    for (const moved of job.reschedules ?? []) host("reschedule-repair", moved.at, `Moved the visit for the ${repair}${moved.reason ? `: ${moved.reason}` : ""}`);
    if (job.cost?.by === "host") host("record-cost", job.cost.at, `Recorded the cost of ${dollarsText(job.cost.cents)} for the ${repair}`);
    if (job.done?.by === "host") host("confirm-repair", job.done.at, `Confirmed the ${repair} is done`);
    // The job's record of each of the host's approvals: the same facts as above, so one whose live field is
    // still there adds nothing, and one whose field was replaced (a moved visit, a second price) comes back.
    for (const step of job.hostSteps ?? []) {
      const pro = step.proId ? proName(step.proId) : "a pro";
      const cents = dollarsText(step.cents ?? 0);
      const task =
        step.kind === "approve-repair" ? `Approved the ${repair}`
        : step.kind === "pick-quote" ? `Picked ${pro}'s quote for the ${repair}`
        : step.kind === "approve-booking" ? `Approved ${pro}'s booking for the ${repair}`
        : step.kind === "approve-price" ? `Approved the new price of ${cents} for the ${repair}`
        : step.kind === "record-cost" ? `Recorded the cost of ${cents} for the ${repair}`
        : step.kind === "confirm-visit" ? `Confirmed ${pro}'s visit for the ${repair}`
        : `Confirmed the ${repair} is done`;
      // Passing on a pro's yes (#243) is one of the host's booking steps.
      host(step.kind === "confirm-visit" ? "approve-booking" : step.kind, step.at, task);
    }
    // A crew's measured days (#237): one row for each workday with an arrival and a departure.
    const crewDays = job.crew ? (records.visits ?? []).filter((visit) => visit.id.startsWith(`crew:${job.id}:`) && measuredVisit(records, visit.id, false)) : [];
    if (booking && crewDays.length > 0) {
      for (const day of crewDays) {
        out.push({
          kind: "repair-visit",
          actor: "pro",
          log: `pro:${booking.proId}`,
          participant: proName(booking.proId),
          at: day.arrival!.at,
          until: day.departure!.at,
          task: `${job.trade} crew day: ${job.what}`,
          reference: `${ref}, ${day.id.split(":")[2]}, ${measuredHow(day)}`,
          onSite: true,
          timing: "measured",
        });
      }
      continue;
    }
    const measured = job.state === "done" && booking ? measuredVisit(records, `repair:${job.id}`, false) : undefined;
    if (measured && booking) {
      const cost = job.cost ? `, cost ${dollarsText(job.cost.cents)} from the ${job.cost.by === "host" ? "host" : job.cost.by === "pro" ? "pro" : "agent"}` : "";
      out.push({
        kind: "repair-visit",
        actor: "pro",
        log: `pro:${booking.proId}`,
        participant: proName(booking.proId),
        at: measured.arrival!.at,
        until: measured.departure!.at,
        task: `${job.trade} visit: ${job.what}`,
        reference: `${ref}${cost}, ${measuredHow(measured)}`,
        onSite: true,
        timing: "measured",
      });
      continue;
    }
    if (job.state === "done" && booking && job.done) {
      const end = booking.extendedUntil ?? booking.until;
      const doneAt = Date.parse(job.done.at);
      const until = doneAt > Date.parse(booking.from) && doneAt <= Date.parse(end) ? job.done.at : end;
      const cost = job.cost ? `, cost ${dollarsText(job.cost.cents)} from the ${job.cost.by === "host" ? "host" : job.cost.by === "pro" ? "pro" : "agent"}` : "";
      out.push({
        kind: "repair-visit",
        actor: "pro",
        log: `pro:${booking.proId}`,
        participant: proName(booking.proId),
        at: booking.from,
        until,
        task: `${job.trade} visit: ${job.what}`,
        reference: `${ref}${cost}`,
        onSite: true,
        timing: "scheduled",
      });
    }
  }
  return out;
};

/** Supply Core: each order as purchasing rows. The host's approval or own order is theirs; the agent's placing is Property Core's. */
export const supplyRows: RowSource = (records) => {
  const file = records.supply;
  if (!file) return [];
  const out: RowFact[] = [];
  const itemName = (id: string) => file.items.find((item) => item.id === id)?.name ?? "an item";
  const linesOf = (items: { itemId: string; qty: number }[]) => items.map((line) => `${itemName(line.itemId)} x${line.qty}`).join(", ");
  for (const order of file.orders) {
    const task = orderTask(order.store, linesOf(order.items), order.chargedCents);
    const reference = `Supply Core order ${order.id}${order.orderNumber ? `, store order ${order.orderNumber}` : ""}`;
    const base = { at: order.at, task, reference, onSite: false };
    if (order.approvedBy === "host-browser") {
      out.push({ ...base, kind: "place-order", actor: "host", log: "owner", participant: "", timing: "rule" });
      continue;
    }
    if (order.approvedBy === "landlord" || order.approvedBy === "grok-card") out.push({ ...base, kind: "approve-order", actor: "host", log: "owner", participant: "", timing: "rule" });
    out.push({ ...base, kind: "auto-order", actor: "system", log: "property-core", participant: "Property Core", timing: "system" });
  }
  // The host's yes to a held cart, kept by Supply Core. While its order is there, the order's rows stand. An
  // unconfirmed order removed as not placed gives back that order's owner fact exactly, so a month confirmed
  // with it keeps one row. A cart that never became an order is its own row.
  const orders = new Set(file.orders.map((order) => order.id));
  // A cart still in the file hasn't closed or become an order yet, even one past its time that no Supply
  // call has swept: its row waits, so it never reads as not placed and then becomes an order too.
  const pending = new Set(file.carts.flatMap((cart) => (cart.approvalId ? [cart.approvalId] : [])));
  for (const approval of file.approvals ?? []) {
    if (approval.orderId && orders.has(approval.orderId)) continue;
    if (pending.has(approval.id)) continue;
    const lines = linesOf(approval.items);
    const owner = { kind: "approve-order" as const, actor: "host" as const, log: "owner" as const, participant: "", onSite: false, timing: "rule" as const };
    if (approval.orderId) {
      out.push({ ...owner, at: approval.orderAt ?? approval.at, task: orderTask(approval.store, lines, approval.totalCents), reference: `Supply Core order ${approval.orderId}` });
      continue;
    }
    out.push({ ...owner, at: approval.at, task: `Approved a supply order from ${approval.store}${lines ? `: ${lines}` : ""}, ${dollarsText(approval.totalCents)}. It wasn't placed.`, reference: `Supply Core approval ${approval.id}` });
  }
  return out;
};

/** A supply order's task line, the same for the order and for its kept approval. */
export function orderTask(store: string, lines: string, cents: number): string {
  return `Supply order from ${store}${lines ? `: ${lines}` : ""}, ${dollarsText(cents)}`;
}

/**
 * Package arrivals (#241): each seen delivery is Property Core's row at the drop, and each bring-in is the
 * person's own: the cleaner's log for the cleaner, otherwise a helper log keyed by a hash, never their phone.
 */
export const packageRows: RowSource = (records) => {
  const supply = records.supply;
  if (!supply) return [];
  const out: RowFact[] = [];
  const itemName = (id: string) => supply.items.find((item) => item.id === id)?.name ?? "an item";
  // Supply Core's orders, and the packages carrier notices in the host's email added (#241).
  for (const order of [...supply.orders, ...(records.packages ? noticeOrders(records.packages) : [])]) {
    if (order.status !== "placed" && order.status !== "delivered") continue;
    // Only deliveries package arrivals registered: an older delivered order adds no row to a confirmed month.
    const arrival = records.packages?.arrivals[deliveryKey(order.id)];
    if (!arrival) continue;
    const seen = effectiveSeen(order, arrival);
    if (!seen) continue;
    const lines = order.items.map((line) => `${itemName(line.itemId)} x${line.qty}`).join(", ");
    const what = `the package from ${order.store}${lines ? `: ${lines}` : ""}`;
    const notice = isNoticeId(order.id) ? records.packages?.notices?.[order.id] : undefined;
    // A carrier's package is named by its carrier and the end of its tracking number, never the whole number.
    const ref = notice ? `${CARRIER_NAMES[notice.carrier]} package ending ${notice.tracking.slice(-4)}` : `Supply Core order ${order.id}`;
    out.push({ kind: "package-drop", actor: "system", log: "property-core", participant: "Property Core", at: seen.at, task: `Package delivered from ${order.store}${lines ? `: ${lines}` : ""}`, reference: `${ref}, seen by ${seen.how}`, onSite: false, timing: "system" });
    const visit = arrival?.visit;
    const inside = arrival?.broughtIn;
    if (!visit || !inside) continue;
    const cleaner = visit.role === "cleaner";
    const name = visit.name ?? (cleaner ? (records.cleanerName ?? "Cleaner") : "Helper");
    // Keyed with the property's own salt, so the key can't be worked back to a phone. A file the desk never
    // salted keys each visit on its own.
    const salt = records.packages?.salt;
    const helperLog = `helper:${createHmac("sha256", salt ?? order.id).update(visit.person).digest("hex").slice(0, 10)}` as const;
    out.push({
      kind: "bring-in",
      actor: cleaner ? "cleaner" : "helper",
      log: cleaner ? "cleaner" : helperLog,
      participant: name,
      at: inside.startedAt ?? inside.at,
      ...(inside.startedAt ? { until: inside.at } : {}),
      task: `Brought in ${what}`,
      reference: `${ref}, bring-in`,
      onSite: true,
      timing: "measured",
      ...(inside.startedAt ? {} : { needs: "No start time for bringing the package in, so the visit has no hours." }),
    });
  }
  return out;
};

/**
 * The owners' own entries on their standing lock codes (#180): arrival, departure and time on site,
 * measured. Each entry is one row: kind "owner-on-site", actor "host", log "owner", timing "measured", from
 * the entry to the next lock from outside, with the lock event as its reference. An entry with no exit
 * the lock reported asks the host when they left.
 */
export const ownerLockEntries: RowSource = (records) =>
  (records.ownerEntries ?? []).map((entry) => ({
    kind: "owner-on-site",
    actor: "host",
    log: "owner",
    participant: "",
    at: entry.at,
    ...(entry.until ? { until: entry.until } : {}),
    task: `On site (${entry.device})`,
    reference: `Lock event ${entry.eventId}`,
    onSite: true,
    timing: "measured",
    ...(entry.until ? {} : { needs: "The lock didn't record when you left. What time was it?" }),
  }));

/** The host's own steps in the newer features (#18): approvals, choices and saves, each from that feature's own record. */
export const hostRows: RowSource = (records) => (records.host ? [...hostStepRows(records.host), ...hostRecordRows(records.host)] : []);

/** The house manager's log and urgent visits (#240). */
export const managerRows: RowSource = (records) => managerFacts(records.manager, (jobId) => checkoutOf(records, jobId));

export const DEFAULT_SOURCES: readonly RowSource[] = [cleanerRows, fixerRows, supplyRows, packageRows, ownerLockEntries, hostRows, managerRows];

const factKey = (fact: RowFact) => `${fact.kind}|${fact.reference}|${fact.at}`;

/** Every fact the sources find, and the kept ones, once each, as they gave it: before the owner rules sort it. */
export function sourceFacts(records: PropertyRecords, sources: readonly RowSource[] = DEFAULT_SOURCES, kept: readonly RowFact[] = []): RowFact[] {
  const seen = new Set<string>();
  const out: RowFact[] = [];
  for (const fact of [...sources.flatMap((source) => source(records)), ...kept]) {
    const key = factKey(fact);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fact);
  }
  return out;
}

/**
 * Every fact the sources find, and the kept ones, each sent to the log it belongs in under `rules`, once,
 * oldest first. `kept` are the host's facts saved with a confirmed month, so a host's approval stays in that
 * month after its record was replaced (a rescheduled booking, a second price, a cleaning's moved dates).
 */
export function rawFacts(records: PropertyRecords, sources: readonly RowSource[] = DEFAULT_SOURCES, kept: readonly RowFact[] = [], kinds?: ReadonlySet<RowKind>, rules: OwnerRules = CURRENT_RULES): RowFact[] {
  const out: RowFact[] = [];
  for (const fact of sourceFacts(records, sources, kept).map((one) => routeFact(one, rules))) {
    // A kind the owner rules leave out, or one a month confirmed before it existed doesn't have, gives no row.
    if (rules.kindsOff.has(fact.kind) || (kinds && !kinds.has(fact.kind))) continue;
    out.push(fact);
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.reference.localeCompare(b.reference) || a.kind.localeCompare(b.kind));
}

/**
 * The host's facts at the same instant came from one action in chat, like saving both cleaning times, or
 * marking a repair done with its cost: they are one owner row, so its minutes are counted once.
 */
export function mergeMoments(facts: readonly RowFact[]): RowFact[] {
  const out: RowFact[] = [];
  const owner = new Map<string, RowFact>();
  for (const fact of facts) {
    if (fact.log !== "owner" || fact.timing !== "rule") {
      out.push(fact);
      continue;
    }
    const first = owner.get(fact.at);
    if (!first) {
      const copy = { ...fact };
      owner.set(fact.at, copy);
      out.push(copy);
      continue;
    }
    if (!first.task.split("; ").includes(fact.task)) first.task = `${first.task}; ${fact.task}`;
    if (!first.reference.split("; ").includes(fact.reference)) first.reference = `${first.reference}; ${fact.reference}`;
  }
  return out;
}

/** Every row's fact: the sources' and the kept ones, routed, once each, with one owner row per action. */
export function factsFrom(records: PropertyRecords, sources: readonly RowSource[] = DEFAULT_SOURCES, kept: readonly RowFact[] = [], kinds?: ReadonlySet<RowKind>, rules: OwnerRules = CURRENT_RULES): RowFact[] {
  return mergeMoments(rawFacts(records, sources, kept, kinds, rules));
}
