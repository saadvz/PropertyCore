import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { zonedParts } from "../core/timezone";
import { readFixer, FIXER_FILE } from "../fixer-core/store";
import type { OccupyInput } from "../fixer-core/window";
import type { DoorAccess } from "../hub/doorAccess";
import { accountOf, peopleFor, streetOf } from "../hub/people";
import { readHubFile, type Stay } from "../hub/store";
import { packagesRelease } from "../locks/settings";
import { ConfirmationBook } from "../operator/confirmations";
import { bringInWindow, wantedBringInCodes } from "./codes";
import { approveQuestion, BRING_IN_ASK, BRING_IN_AUTO, bringInCodeText, duringStayNote, refusedNote, textedNote, textsOffNote, unsureNote } from "./texts";
import { readSupply, type Order, type SupplyFile } from "../supply-core/store";
import { deliveryKey, effectiveSeen, idOfKey, isNoticeId, noticeFor, noticeId, noticeOrders, PackagesFileError, readPackages, writePackages, type Arrival, type BringInRole, type BringInVisit, type CarrierNotice, type PackagesFile, type SeenHow } from "./store";
import { addressMatch, CARRIER_NAMES, CARRIER_SENDERS, normalOrderNumber, readCarrierEmail, type CarrierEmailInput, type CarrierRefusal, type LocalStamp, type NoticeStatus } from "./carrierEmail";
import { zonedTimeToUtc } from "../core/timezone";

/**
 * Package arrivals' desk for one property (#241). Expected deliveries are Supply Core's placed orders, read from
 * `supply.json` on every call and never written there. This desk keeps when each was seen and how, the
 * bring-it-in visit, and the flags the host was told. Off connected locks it texts nobody, the bring-in person
 * included: the result goes back to the host's agent. On connected locks (#180), `syncCodes` puts the person's
 * own bring-in code on the locks and texts it to them once, under the host's `release.packages` choice.
 */

export interface PackageReply {
  text: string;
  structured?: Record<string, unknown>;
  isError: boolean;
}

export interface PackageDeps {
  now(): Date;
  /** The property's door access. A bring-in code is made only when it says the property is on connected locks. */
  door?(): DoorAccess | undefined;
  /** Sends one text through the consent-checked live path. True when it went. The body is never kept. */
  send?(to: string, body: string): Promise<boolean>;
  /** True when texts can go out from this property now (the host's phone confirmed). */
  textsAllowed?(): Promise<boolean>;
  /**
   * True when the host-alert clock (#250) tells the host about packages not seen by 9 PM at this property. Then
   * check_packages never marks one told: it lists a due one read only, under notSeenPending.
   */
  alertsByClock?(): boolean;
}

/** Where the bring-in code stands, as a visit shows it on connected locks. Never the code. */
export type BringInCodeState = "after-drop" | "waiting-for-ok" | "goes-by-text" | "texted" | "none-during-stay";

/** Fixer Core's default time kept free before a check-in, used when Fixer Core has none saved here. */
const DEFAULT_BUFFER_MINUTES = 60;

/** Local time at the property after which a package expected that day and not seen is flagged. */
export const END_OF_DAY = "21:00";
/** A delivery placed or expected longer ago than this is no longer listed, unless its visit is still open. */
export const ARRIVALS_DAYS = 30;
export const MAX_BRING_IN_HOURS = 72;
const SEEN_HOWS: readonly SeenHow[] = ["tracking", "host", "camera"];

export const ASK_HOURS =
  "Ask the host how many hours a package may sit at the door before someone brings it in, from 1 to 72, then call save_package_settings with bringInHours.";
/** The plan_bring_in reply's next step while the per-visit code waits on the lock connection (#180). */
export const CODE_WAITING =
  "Tell the host who is bringing it in and by when. Property Core doesn't text them yet: the bring-in code comes with the lock connection, so for now the host tells them and lets them in their usual way.";
const BRING_IN_ROLES: readonly BringInRole[] = ["cleaner", "co-host", "assistant"];
const PHONE = /^\+\d{8,15}$/;
const MAX_NOTE = 200;
const NO_PEOPLE =
  "This property has no shared people list, so I can't check who said YES. The bring-in person has to be saved on the property's account first. Until then, the host brings it in or lets someone in their usual way.";
const NO_TIME_ZONE = "The property's time zone isn't saved yet, so a package not seen by the end of its day can't be flagged. Save the property's address to turn that on.";
const NO_SUPPLY = "Supply Core's record (supply.json) can't be read, so I can't see the orders. Nothing was changed. Tell the host it needs a look.";
const UNKNOWN_ORDER = "There's no expected delivery with that id at this property: a placed Supply Core order, or a package from a carrier's email.";
/** check_packages' next step for packages the host-alert clock (#250) tells the host about. */
export const NOT_SEEN_PENDING = "Property Core tells the host about each package in notSeenPending through their alerts. Don't tell them again.";
const MAX_ALERT_ITEMS = 3;

export interface Visit {
  orderId: string;
  name?: string;
  /** When it should be inside: the drop plus the host's hours. Absent until the drop is seen. */
  by?: string;
  /** Why the person can't bring it in any more, like a STOP since it was planned. */
  problem?: string;
  /** On connected locks only: where their own bring-in code stands. */
  code?: BringInCodeState;
}

/** supply.json is there but can't be read. A refusal, never a crash. */
class SupplyUnreadable extends Error {}

export interface Delivery {
  orderId: string;
  store: string;
  items: string[];
  expectedBy?: string;
  seen?: { at: string; how: SeenHow };
  /** When a carrier's email told about it (#241): the carrier, and where it stood in the newest notice. */
  carrier?: { name: string; status: NoticeStatus; leftAt?: string };
}

const ok = (structured: Record<string, unknown>): PackageReply => ({ text: JSON.stringify(structured), structured, isError: false });
const fail = (text: string): PackageReply => ({ text, isError: true });

/** An ISO instant, or undefined when it isn't one. */
function instant(value: unknown): Date | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export class PackageDesk {
  private approvals: ConfirmationBook | undefined;

  constructor(
    protected readonly root: string,
    protected readonly deps: PackageDeps,
  ) {}

  /** The door, when this property is on connected locks; undefined otherwise, and everything stays as before. */
  protected lockDoor(): DoorAccess | undefined {
    try {
      const door = this.deps.door?.();
      return door?.connected() ? door : undefined;
    } catch {
      return undefined;
    }
  }

  protected stays(): Stay[] {
    try {
      return readHubFile(this.root)?.stays ?? [];
    } catch {
      return [];
    }
  }

  protected occupy(): OccupyInput {
    const property = readHubFile(this.root)?.property;
    let buffer = DEFAULT_BUFFER_MINUTES;
    try {
      if (existsSync(join(this.root, FIXER_FILE))) buffer = readFixer(this.root).settings.checkInBufferMinutes ?? DEFAULT_BUFFER_MINUTES;
    } catch {
      // A damaged Fixer Core record keeps the default buffer.
    }
    return {
      timeZone: this.timeZone() ?? "UTC",
      ...(property?.checkoutTime ? { checkoutTime: property.checkoutTime } : {}),
      ...(property?.checkInTime ? { checkInTime: property.checkInTime } : {}),
      checkInBufferMinutes: buffer,
    };
  }

  /** Where this visit's code stands on connected locks. Undefined off them. */
  protected codeState(door: DoorAccess | undefined, order: Order, arrival: Arrival, hours: number | undefined): BringInCodeState | undefined {
    const visit = arrival.visit;
    if (!door || !visit) return undefined;
    if (visit.codeTextSent) return "texted";
    const seen = this.seenOf(order, arrival);
    const planned = visit.hours ?? hours;
    if (!seen || planned === undefined) return "after-drop";
    if (bringInWindow({ seenAt: seen.at, plannedAt: visit.plannedAt, hours: planned }, this.stays(), this.occupy()) === "during-stay") return "none-during-stay";
    return packagesRelease(door.locks()) === "automatic" || visit.codeYesAt ? "goes-by-text" : "waiting-for-ok";
  }

  /** The next step for the host's agent once a visit is planned: as before off connected locks. */
  protected codeNext(door: DoorAccess | undefined): string {
    if (!door) return CODE_WAITING;
    return packagesRelease(door.locks()) === "automatic" ? BRING_IN_AUTO : BRING_IN_ASK;
  }

  /** A broken packages.json is a plain refusal, and nothing is written over it. */
  protected guarded(run: () => PackageReply): PackageReply {
    try {
      return run();
    } catch (error) {
      if (error instanceof PackagesFileError) return fail(error.message);
      if (error instanceof SupplyUnreadable) return fail(NO_SUPPLY);
      throw error;
    }
  }

  protected timeZone(): string | undefined {
    try {
      return readHubFile(this.root)?.property?.timeZone;
    } catch {
      return undefined;
    }
  }

  protected supply(): SupplyFile {
    let file: SupplyFile;
    try {
      file = readSupply(this.root);
    } catch {
      throw new SupplyUnreadable();
    }
    if (!Array.isArray(file.orders) || !Array.isArray(file.items)) throw new SupplyUnreadable();
    return file;
  }

  /** A random salt for this property's helper log keys, made once with the first visit. */
  protected salted(file: PackagesFile): void {
    file.salt ??= randomBytes(16).toString("hex");
  }

  /**
   * The deliveries at all: Supply Core's placed or delivered orders, and the packages carrier notices added (#241).
   * A Supply Core order a notice matched takes the carrier's newest expected day, read here and never written back.
   */
  protected placed(supply: SupplyFile, file: Pick<PackagesFile, "notices">): Order[] {
    const own = supply.orders
      .filter((order) => order.status === "placed" || order.status === "delivered")
      .map((order) => {
        const notice = file.notices ? noticeFor(file, order.id) : undefined;
        return notice?.expectedBy && !order.deliveredAt ? { ...order, expectedBy: notice.expectedBy } : order;
      });
    return [...own, ...noticeOrders(file)];
  }

  /** The carrier notice behind a delivery: its own, or the newest one matched to a Supply Core order. */
  protected noticeOf(file: Pick<PackagesFile, "notices">, id: string): CarrierNotice | undefined {
    return isNoticeId(id) ? file.notices?.[id] : noticeFor(file, id);
  }

  /**
   * The deliveries to list: placed or expected in the last 30 days, or with a bring-in visit still open, so an
   * old order nobody planned stops showing up and an open visit never drops off.
   */
  protected orders(supply: SupplyFile, file: PackagesFile): Order[] {
    const since = this.deps.now().getTime() - ARRIVALS_DAYS * 86_400_000;
    return this.placed(supply, file).filter((order) => {
      const arrival = file.arrivals[deliveryKey(order.id)];
      if (arrival?.visit && !arrival.broughtIn) return true;
      const latest = Math.max(Date.parse(order.at), order.expectedBy ? Date.parse(`${order.expectedBy}T23:59:59Z`) : 0);
      return latest >= since;
    });
  }

  /** Any placed order, however old: a write about it is always taken. */
  protected order(supply: SupplyFile, file: Pick<PackagesFile, "notices">, orderId: unknown): Order | undefined {
    return typeof orderId === "string" ? this.placed(supply, file).find((order) => order.id === orderId) : undefined;
  }

  protected seenOf(order: Order, arrival: Arrival | undefined): Delivery["seen"] {
    return effectiveSeen(order, arrival);
  }

  protected delivery(supply: SupplyFile, order: Order, arrival: Arrival | undefined, file?: Pick<PackagesFile, "notices">): Delivery {
    const name = (id: string) => supply.items.find((item) => item.id === id)?.name ?? "an item";
    const seen = this.seenOf(order, arrival);
    const notice = file ? this.noticeOf(file, order.id) : undefined;
    return {
      orderId: order.id,
      store: order.store,
      items: order.items.map((line) => `${name(line.itemId)} x${line.qty}`),
      ...(order.expectedBy ? { expectedBy: order.expectedBy } : {}),
      ...(seen ? { seen } : {}),
      ...(notice ? { carrier: { name: CARRIER_NAMES[notice.carrier], status: notice.status, ...(notice.leftAt ? { leftAt: notice.leftAt } : {}) } } : {}),
    };
  }

  /** True once the property's day for `expectedBy` has ended: a later date, or that date from 9 PM. */
  protected pastEndOfDay(expectedBy: string, timeZone: string): boolean {
    const { year, month, day, hour, minute } = zonedParts(this.deps.now(), timeZone);
    const today = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const clock = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    return today > expectedBy || (today === expectedBy && clock >= END_OF_DAY);
  }

  /**
   * Packages expected on a day, not seen by 9 PM local that day, and not told to the host yet, each with the host's
   * alert text (#250). Read only: the host-alert clock keeps each alert first, then calls markNotSeenTold.
   */
  dueNotSeen(label: string): { key: string; text: string }[] {
    const timeZone = this.timeZone();
    if (!timeZone) return [];
    const supply = this.supply();
    const file = readPackages(this.root);
    const today = (() => {
      const { year, month, day } = zonedParts(this.deps.now(), timeZone);
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    })();
    const due: { key: string; text: string }[] = [];
    for (const order of this.orders(supply, file)) {
      const key = deliveryKey(order.id);
      const arrival = file.arrivals[key];
      if (arrival?.broughtIn || arrival?.notSeenTold) continue;
      const delivery = this.delivery(supply, order, arrival, file);
      if (delivery.seen || !order.expectedBy || !this.pastEndOfDay(order.expectedBy, timeZone)) continue;
      due.push({ key, text: notSeenText(label, delivery, order.expectedBy === today ? "today" : `on ${dayWords(order.expectedBy)}`) });
    }
    return due;
  }

  /** Records packages as told not seen, by key, so neither the clock nor check_packages tells them again. */
  markNotSeenTold(keys: readonly string[]): void {
    if (!keys.length) return;
    const file = readPackages(this.root);
    let changed = false;
    for (const key of keys) {
      const arrival = file.arrivals[key] ?? {};
      if (arrival.notSeenTold) continue;
      file.arrivals[key] = { ...arrival, notSeenTold: true };
      changed = true;
    }
    if (changed) writePackages(this.root, file);
  }

  /** Every expected delivery in its place, with the flags the host hasn't been told yet. */
  check(): PackageReply {
    return this.guarded(() => {
      // Without a time zone everything is still listed; only the end-of-day flag waits on it.
      const timeZone = this.timeZone();
      const supply = this.supply();
      const file = readPackages(this.root);
      const expected: Delivery[] = [];
      const notSeen: Delivery[] = [];
      const notSeenPending: Delivery[] = [];
      const waiting: Delivery[] = [];
      const toBringIn: Delivery[] = [];
      const visits: Visit[] = [];
      const bringInLate: Visit[] = [];
      let blocked = false;
      const now = this.deps.now().getTime();
      let changed = false;
      const door = this.lockDoor();
      for (const order of this.orders(supply, file)) {
        const key = deliveryKey(order.id);
        // Registered once listed, so the hours log logs its drop. An order never listed adds no row, so a
        // month the host confirmed before package arrivals ran doesn't change under them.
        if (!file.arrivals[key]) {
          file.arrivals[key] = {};
          changed = true;
        }
        const arrival = file.arrivals[key];
        if (arrival?.broughtIn) continue;
        const delivery = this.delivery(supply, order, arrival, file);
        if (arrival?.visit) {
          const visit = this.visitOf(order.id, arrival.visit, delivery.seen, file.settings.bringInHours);
          const code = this.codeState(door, order, arrival, file.settings.bringInHours);
          if (code) visit.code = code;
          const picked = this.pick(arrival.visit.person);
          if ("problem" in picked) {
            visit.problem = picked.problem;
            blocked = true;
          }
          visits.push(visit);
          if (visit.by && Date.parse(visit.by) <= now && !arrival.lateTold) {
            bringInLate.push(visit);
            file.arrivals[key] = { ...arrival, lateTold: true };
            changed = true;
          }
        }
        if (delivery.seen) {
          if (!arrival?.visit) toBringIn.push(delivery);
          continue;
        }
        if (!order.expectedBy || !timeZone || !this.pastEndOfDay(order.expectedBy, timeZone)) {
          expected.push(delivery);
        } else if (arrival?.notSeenTold) {
          waiting.push(delivery);
        } else if (this.deps.alertsByClock?.() === true) {
          notSeenPending.push(delivery);
        } else {
          notSeen.push(delivery);
          file.arrivals[key] = { ...arrival, notSeenTold: true };
          changed = true;
        }
      }
      if (changed) writePackages(this.root, file);
      const cameraSightings = this.openSightings(file);
      const fallback = this.defaultPerson(file.settings.person);
      const next: string[] = [];
      if (cameraSightings.length) next.push("A package was seen on camera at each time in cameraSightings, and it isn't clear which delivery it was. Ask the host, then call mark_package_seen with how camera and that time.");
      if (notSeen.length) next.push("Tell the host once about each package in notSeen: it was expected and nothing confirmed it arrived by the end of the day. Check its tracking.");
      if (notSeenPending.length) next.push(NOT_SEEN_PENDING);
      if (toBringIn.length) {
        next.push(
          fallback && !fallback.problem
            ? `Ask the host who should bring in each package in toBringIn, then call plan_bring_in. Leave person out to use their default, ${fallback.name ?? "the saved person"}.`
            : "Ask the host who should bring in each package in toBringIn, then call plan_bring_in.",
        );
      }
      if (fallback?.problem) next.push(`The host's default bring-in person, ${fallback.name ?? "the saved person"}, can't be used: ${fallback.problem} Ask the host to pick someone else or clear the default.`);
      if (blocked) next.push("A person in visits can't bring their package in any more (see problem). Ask the host who should do it instead, then call plan_bring_in for someone else.");
      if (bringInLate.length) next.push("Tell the host once about each visit in bringInLate: the package isn't marked inside by its deadline.");
      return ok({
        expected,
        notSeen,
        ...(notSeenPending.length ? { notSeenPending } : {}),
        waiting,
        toBringIn,
        visits,
        bringInLate,
        ...(cameraSightings.length ? { cameraSightings } : {}),
        ...(fallback ? { defaultPerson: fallback } : {}),
        ...(file.settings.bringInHours === undefined ? { ask: ASK_HOURS } : {}),
        ...(timeZone ? {} : { timeZone: NO_TIME_ZONE }),
        ...(next.length ? { next: next.join(" ") } : {}),
      });
    });
  }

  /** Camera sightings kept for the host, from the last 3 days, that no delivery was since marked seen at. */
  protected openSightings(file: PackagesFile): string[] {
    const since = this.deps.now().getTime() - 3 * 86_400_000;
    const claimed = new Set(Object.values(file.arrivals).flatMap((arrival) => (arrival.seen?.how === "camera" ? [Date.parse(arrival.seen.at)] : [])));
    return (file.cameraSightings ?? []).filter((at) => Date.parse(at) >= since && !claimed.has(Date.parse(at)));
  }

  /**
   * A package drop the property's camera saw (#239). With exactly one delivery expected that day and not yet seen,
   * it is marked seen on camera. Otherwise the sighting is kept, and check_packages asks the host which it was.
   */
  cameraSighting(input: { at: string }): PackageReply {
    return this.guarded(() => {
      const when = Date.parse(input.at);
      if (!Number.isFinite(when)) return fail("Give the sighting's time as an ISO time.");
      const at = new Date(when).toISOString();
      const timeZone = this.timeZone();
      const supply = this.supply();
      const file = readPackages(this.root);
      let today: Order[] = [];
      if (timeZone) {
        const { year, month, day } = zonedParts(new Date(when), timeZone);
        const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        today = this.orders(supply, file).filter((order) => order.expectedBy === date && !file.arrivals[deliveryKey(order.id)]?.broughtIn && when >= Date.parse(order.at));
      }
      // The camera sends several events for one drop: one within 10 minutes of a drop it already saw is that drop.
      const recent = today.find((order) => {
        const seen = this.seenOf(order, file.arrivals[deliveryKey(order.id)]);
        return seen?.how === "camera" && Math.abs(when - Date.parse(seen.at)) <= 10 * 60_000;
      });
      if (recent) return ok({ matched: recent.id, repeat: true });
      const unseen = today.filter((order) => !this.seenOf(order, file.arrivals[deliveryKey(order.id)]));
      // The day's only delivery: a camera sighting marks it, and replaces a carrier's or the host's.
      const only = unseen.length === 1 ? unseen[0] : unseen.length === 0 && today.length === 1 ? today[0] : undefined;
      if (only) {
        const seen = this.seenOf(only, file.arrivals[deliveryKey(only.id)]);
        // The camera sends several events for one drop: a later one is the same drop, not a new package.
        if (seen?.how === "camera") return ok({ matched: only.id, repeat: true, seen });
        const reply = this.markSeen({ orderId: only.id, how: "camera", at });
        return reply.isError ? reply : ok({ ...reply.structured, matched: only.id });
      }
      // Every delivery expected today is already seen: another event of a drop already counted. Nothing to ask.
      if (today.length > 0 && unseen.length === 0) return ok({ matched: null, repeat: true });
      const candidates = unseen;
      if (!(file.cameraSightings ?? []).includes(at)) writePackages(this.root, { ...file, cameraSightings: [...(file.cameraSightings ?? []), at].slice(-50) });
      return ok({ matched: null, kept: at, next: candidates.length ? "More than one delivery was expected that day; check_packages lists the sighting for the host." : "No delivery was expected that day; check_packages lists the sighting for the host." });
    });
  }

  /** Records the drop. A camera sighting replaces any other; otherwise the earliest signal is kept. */
  markSeen(input: { orderId?: unknown; how?: unknown; at?: unknown }): PackageReply {
    return this.guarded(() => {
      if (typeof input.how !== "string" || !(SEEN_HOWS as readonly string[]).includes(input.how)) return fail("Say how the drop was confirmed: tracking, host, or camera.");
      const how = input.how as SeenHow;
      const now = this.deps.now();
      const when = input.at === undefined ? now : instant(input.at);
      if (!when) return fail("Give the time as an ISO time, like 2026-11-17T15:00:00Z.");
      if (when.getTime() > now.getTime()) return fail("That time hasn't happened yet.");
      const supply = this.supply();
      const file = readPackages(this.root);
      const order = this.order(supply, file, input.orderId);
      if (!order) return fail(UNKNOWN_ORDER);
      if (when.getTime() < Date.parse(order.at)) return fail(isNoticeId(order.id) ? "That's before the carrier's first email about it." : "That's before the order was placed.");
      const key = deliveryKey(order.id);
      const arrival: Arrival = { ...file.arrivals[key] };
      if (arrival.broughtIn && when.getTime() > Date.parse(arrival.broughtIn.at)) return fail("That's after the package was marked inside.");
      const own = arrival.seen;
      const at = when.toISOString();
      if (!own || how === "camera" || (own.how !== "camera" && Date.parse(at) < Date.parse(own.at))) arrival.seen = { at, how };
      // A saved default person is the host's pick: their visit is planned as soon as the drop is seen.
      const person = file.settings.person;
      const hours = file.settings.bringInHours;
      let skipped: { name?: string; problem: string } | undefined;
      if (!arrival.visit && !arrival.broughtIn && person && hours !== undefined) {
        const picked = this.pick(person);
        if ("role" in picked) {
          arrival.visit = { person, ...(picked.name ? { name: picked.name } : {}), role: picked.role, plannedAt: now.toISOString(), hours };
          this.salted(file);
        } else {
          const name = this.nameOf(person);
          skipped = { ...(name ? { name } : {}), problem: picked.problem };
        }
      }
      file.arrivals[key] = arrival;
      writePackages(this.root, file);
      const seen = this.seenOf(order, arrival);
      const door = this.lockDoor();
      const visit = arrival.visit ? { ...this.visitOf(order.id, arrival.visit, seen, hours), code: this.codeState(door, order, arrival, hours) ?? "waiting" } : undefined;
      if (visit) return ok({ seen, orderId: order.id, visit, next: this.codeNext(door) });
      if (skipped) {
        const next = `The host's default bring-in person, ${skipped.name ?? "the saved person"}, wasn't asked: ${skipped.problem} Ask the host who should bring it in, then call plan_bring_in.`;
        return ok({ seen, orderId: order.id, defaultSkipped: skipped, next });
      }
      return ok({ seen, orderId: order.id });
    });
  }

  /** The visit as the host sees it: who, and when it should be inside once the drop is seen. */
  protected visitOf(orderId: string, visit: BringInVisit, seen: Delivery["seen"], hours: number | undefined): Visit {
    const planned = visit.hours ?? hours;
    const by = seen && planned !== undefined ? new Date(Date.parse(seen.at) + planned * 3_600_000).toISOString() : undefined;
    return { orderId, ...(visit.name ? { name: visit.name } : {}), ...(by ? { by } : {}) };
  }

  /** The saved default person as check_packages shows them: their name, and why they can't be used, if so. */
  protected defaultPerson(phone: string | undefined): { name?: string; problem?: string } | undefined {
    if (!phone) return undefined;
    const picked = this.pick(phone);
    const name = "role" in picked ? picked.name : this.nameOf(phone);
    return { ...(name ? { name } : {}), ...("problem" in picked ? { problem: picked.problem } : {}) };
  }

  /** The person's name on the shared people list, whatever their state. */
  protected nameOf(phone: string): string | undefined {
    const place = accountOf(this.root);
    if (!place) return undefined;
    return peopleFor(place.accountRoot, { now: () => this.deps.now() }).person(phone)?.name;
  }

  /** Whether this phone may bring a package in here: saved on the property as cleaner, co-host or assistant, said YES, no STOP. */
  protected pick(phone: unknown): { name?: string; role: BringInRole } | { problem: string } {
    if (typeof phone !== "string" || !PHONE.test(phone)) return { problem: "Give the person's phone in +1 format, as saved for this property." };
    const place = accountOf(this.root);
    if (!place) return { problem: NO_PEOPLE };
    const people = peopleFor(place.accountRoot, { now: () => this.deps.now() });
    const roles = people.rolesOn(phone, place.propertyId);
    if (roles.length === 0) return { problem: "That person isn't saved for this property. Save them first, then they reply YES." };
    const role = roles.find((entry): entry is BringInRole => (BRING_IN_ROLES as readonly string[]).includes(entry));
    if (!role) return { problem: "The bring-in person has to be the property's cleaner, a co-host or an assistant." };
    if (people.stopped(phone)) return { problem: "That person texted STOP, so they can't be asked to bring it in." };
    if (!people.optedIn(phone)) return { problem: "That person hasn't said YES to texts yet, so they can't be the bring-in person." };
    const name = people.person(phone)?.name;
    return { ...(name ? { name } : {}), role };
  }

  /** The bring-it-in visit for one delivery: the host's pick, or their saved default. */
  planBringIn(input: { orderId?: unknown; person?: unknown }): PackageReply {
    return this.guarded(() => {
      const supply = this.supply();
      const file = readPackages(this.root);
      const order = this.order(supply, file, input.orderId);
      if (!order) return fail(UNKNOWN_ORDER);
      if (file.settings.bringInHours === undefined) return fail(ASK_HOURS);
      const phone = input.person ?? file.settings.person;
      if (phone === undefined) return fail("Ask the host who should bring it in: their cleaner, a co-host or an assistant saved for this property. Or save a default person with save_package_settings.");
      const picked = this.pick(phone);
      if ("problem" in picked) return fail(picked.problem);
      const key = deliveryKey(order.id);
      const arrival: Arrival = { ...file.arrivals[key] };
      if (arrival.broughtIn) return fail("That package is already marked inside.");
      arrival.visit = { person: phone as string, ...(picked.name ? { name: picked.name } : {}), role: picked.role, plannedAt: this.deps.now().toISOString(), hours: file.settings.bringInHours };
      delete arrival.lateTold;
      file.arrivals[key] = arrival;
      this.salted(file);
      writePackages(this.root, file);
      const visit = this.visitOf(order.id, arrival.visit, this.seenOf(order, arrival), file.settings.bringInHours);
      const door = this.lockDoor();
      return ok({ ...visit, code: this.codeState(door, order, arrival, file.settings.bringInHours) ?? "waiting", next: this.codeNext(door) });
    });
  }

  /** The package is inside: closes its visit. Times come from the person, as the host passes them on. */
  markBroughtIn(input: { orderId?: unknown; at?: unknown; startedAt?: unknown; note?: unknown; replace?: unknown }): PackageReply {
    return this.guarded(() => {
      const supply = this.supply();
      const file = readPackages(this.root);
      const order = this.order(supply, file, input.orderId);
      if (!order) return fail(UNKNOWN_ORDER);
      const key = deliveryKey(order.id);
      const arrival: Arrival = { ...file.arrivals[key] };
      const seen = this.seenOf(order, arrival);
      if (!seen) return fail("That package hasn't been seen at the door yet. Call mark_package_seen first.");
      if (!arrival.visit) return fail("No one is set to bring that package in. Call plan_bring_in with the person the host picked first.");
      if (input.replace !== undefined && typeof input.replace !== "boolean") return fail("Give replace as true or false.");
      if (arrival.broughtIn && input.replace !== true) {
        return fail(`That package is already marked inside at ${arrival.broughtIn.at}. If the host is correcting it, call mark_brought_in again with replace: true.`);
      }
      const now = this.deps.now();
      const end = input.at === undefined ? now : instant(input.at);
      const start = input.startedAt === undefined ? undefined : instant(input.startedAt);
      if (!end || (input.startedAt !== undefined && !start)) return fail("Give the times as ISO times, like 2026-11-17T15:00:00Z.");
      if (end.getTime() > now.getTime()) return fail("That time hasn't happened yet.");
      const dropped = Date.parse(seen.at);
      if (end.getTime() < dropped || (start && start.getTime() < dropped)) return fail("That's before the package was seen at the door.");
      if (start && start.getTime() > end.getTime()) return fail("The start has to be before the time it was inside.");
      if (input.note !== undefined && typeof input.note !== "string") return fail("Give the note as text.");
      if (typeof input.note === "string" && !input.note.trim()) return fail("The note is empty. Leave it out, or say what happened.");
      if (typeof input.note === "string" && input.note.length > MAX_NOTE) return fail(`Keep the note to ${MAX_NOTE} characters.`);
      if (typeof input.note === "string" && /\d{4,}/.test(input.note)) return fail("Leave codes and long numbers out of the note.");
      arrival.broughtIn = { at: end.toISOString(), ...(start ? { startedAt: start.toISOString() } : {}), ...(typeof input.note === "string" ? { note: input.note.trim() } : {}) };
      file.arrivals[key] = arrival;
      writePackages(this.root, file);
      const visit = this.visitOf(order.id, arrival.visit, seen, file.settings.bringInHours);
      return ok({
        orderId: order.id,
        ...(visit.name ? { name: visit.name } : {}),
        ...(start ? { minutes: Math.round((end.getTime() - start.getTime()) / 60_000) } : {}),
        ...(visit.by ? { onTime: end.getTime() <= Date.parse(visit.by) } : {}),
      });
    });
  }

  /**
   * approve_bring_in_code: the host's OK to text the bring-in person their own code, on connected locks with
   * `release.packages` on ask. Two calls: the question and an approval code, then the code. Never returns a code.
   */
  approveCode(input: { orderId?: unknown; confirmation?: unknown }): PackageReply {
    return this.guarded(() => {
      const door = this.lockDoor();
      if (!door) return fail("The bring-in code needs connected locks at this property. Until then, the host lets the person in their usual way.");
      if (packagesRelease(door.locks()) === "automatic") return fail("Bring-in codes go out on their own here (automatic), so there's nothing to OK.");
      const supply = this.supply();
      const file = readPackages(this.root);
      const order = this.order(supply, file, input.orderId);
      if (!order) return fail(UNKNOWN_ORDER);
      const arrival = file.arrivals[deliveryKey(order.id)];
      const visit = arrival?.visit;
      if (!arrival || !visit) return fail("No one is set to bring that package in. Call plan_bring_in with the person the host picked first.");
      if (arrival.broughtIn) return fail("That package is already marked inside.");
      if (visit.codeYesAt) return ok({ orderId: order.id, okayed: true, next: "Already OK'd." });
      const seen = this.seenOf(order, arrival);
      const hours = visit.hours ?? file.settings.bringInHours ?? 0;
      const until = seen ? new Date(Date.parse(seen.at) + hours * 3_600_000).toISOString() : undefined;
      const question = approveQuestion({ ...(visit.name ? { name: visit.name } : {}), until: until ?? new Date(Date.parse(visit.plannedAt) + hours * 3_600_000).toISOString(), timeZone: this.timeZone() ?? "UTC" });
      const fingerprint = createHash("sha256").update(JSON.stringify([order.id, visit.person, visit.plannedAt])).digest("hex");
      const approvals = (this.approvals ??= new ConfirmationBook(10 * 60_000, () => this.deps.now().getTime(), { file: join(this.root, "packages-approvals.json") }));
      if (typeof input.confirmation !== "string") return ok({ question, confirmation: approvals.issue("bring-in-code", order.id, fingerprint, question).code });
      try {
        approvals.redeem(input.confirmation, "bring-in-code", order.id, fingerprint);
      } catch {
        return fail("That approval code has ended or doesn't match. Ask the host again.");
      }
      this.patchVisit(order.id, visit, (current) => {
        current.codeYesAt = this.deps.now().toISOString();
      });
      return ok({ orderId: order.id, okayed: true, next: `${visit.name ?? "They"} get the bring-in code by text once the drop is seen.` });
    });
  }

  /**
   * Changes one visit in a fresh read of packages.json, only while it's still the same visit (same person, same
   * planning), so a tool call that ran in between is never written over.
   */
  protected patchVisit(orderId: string, visit: BringInVisit, change: (current: BringInVisit) => void): void {
    const file = readPackages(this.root);
    const current = file.arrivals[deliveryKey(orderId)]?.visit;
    if (!current || current.person !== visit.person || current.plannedAt !== visit.plannedAt) return;
    change(current);
    writePackages(this.root, file);
  }

  /**
   * On connected locks: puts the bring-in codes the property wants on the locks (and takes the rest off), then
   * texts each person their own code once, when the host chose automatic or OK'd it. Returns notes for the host,
   * never a code. Off connected locks, does nothing.
   */
  async syncCodes(): Promise<{ notes: string[] }> {
    const door = this.lockDoor();
    if (!door) return { notes: [] };
    let file: PackagesFile;
    let orders: Order[];
    try {
      file = readPackages(this.root);
      orders = this.placed(this.supply(), file);
    } catch {
      return { notes: [] };
    }
    const { wanted, duringStay } = wantedBringInCodes(file, orders, { now: this.deps.now(), stays: this.stays(), occupy: this.occupy(), canPick: (phone) => "role" in this.pick(phone) });
    const notes: string[] = [];
    try {
      for (const note of await door.syncGrants("bring-in", wanted)) notes.push(note.text);
    } catch {
      return { notes };
    }
    for (const orderId of duringStay) {
      const visit = file.arrivals[deliveryKey(orderId)]?.visit;
      if (!visit || visit.codeTold?.includes("during-stay")) continue;
      this.patchVisit(orderId, visit, (current) => (current.codeTold ??= []).push("during-stay"));
      notes.push(duringStayNote({ ...(visit.name ? { name: visit.name } : {}) }));
    }
    const automatic = packagesRelease(door.locks()) === "automatic";
    for (const want of wanted) {
      const orderId = idOfKey(want.jobId);
      const visit = file.arrivals[want.jobId]?.visit;
      if (!visit || visit.person !== want.person) continue;
      notes.push(...(await this.releaseCode(door, orderId, visit, want.window, automatic)));
    }
    return { notes };
  }

  /** One visit's code text: at most once, the mark saved before the send. */
  private async releaseCode(door: DoorAccess, orderId: string, visit: BringInVisit, window: { from: string; until: string }, automatic: boolean): Promise<string[]> {
    const name = visit.name ? { name: visit.name } : {};
    const told = (kind: string) => visit.codeTold?.includes(kind) === true;
    const tell = (kind: string, text: string): string[] => {
      if (told(kind)) return [];
      this.patchVisit(orderId, visit, (current) => (current.codeTold ??= []).push(kind));
      (visit.codeTold ??= []).push(kind);
      return [text];
    };
    if (visit.codeTextAt) return visit.codeTextSent ? [] : tell("unsure", unsureNote(name));
    if (!automatic && !visit.codeYesAt) return [];
    let allowed = false;
    try {
      allowed = Boolean(this.deps.send) && (await this.deps.textsAllowed?.()) === true;
    } catch {
      allowed = false;
    }
    if (!allowed) return tell("texts-off", textsOffNote(name));
    const at = this.deps.now().toISOString();
    this.patchVisit(orderId, visit, (current) => {
      current.codeTextAt = at;
    });
    visit.codeTextAt = at;
    const grant = await door.request({ person: visit.person, window, purpose: "bring-in", jobId: deliveryKey(orderId), ...(visit.name ? { label: visit.name } : {}) });
    const notes = (grant.notes ?? []).map((note) => note.text);
    if (!grant.ok || !/^\d{4,8}$/.test(grant.code)) return [...notes, ...tell("refused", refusedNote(name))];
    const street = streetOf(readHubFile(this.root)?.property?.address ?? "");
    let sent = false;
    try {
      sent = (await this.deps.send!(visit.person, bringInCodeText({ ...name, street, code: grant.code, ...(grant.lockLocation ? { lockLocation: grant.lockLocation } : {}), ...(grant.doors ? { doors: grant.doors } : {}), until: window.until, timeZone: this.timeZone() ?? "UTC" }))) === true;
    } catch {
      // Whether it went is unknown, so it is never sent again.
    }
    if (!sent) return [...notes, ...tell("unsure", unsureNote(name))];
    this.patchVisit(orderId, visit, (current) => {
      current.codeTextSent = true;
    });
    visit.codeTextSent = true;
    return [...notes, textedNote(name)];
  }

  /**
   * read_carrier_email (#241): one carrier notice the host's agent read in the host's email. A package going to this
   * property becomes an expected delivery, or updates the Supply Core order whose number it shows; "delivered" marks
   * the drop seen by tracking, as Supply Core's own tracking does. Only the carriers' exact addresses are read; a
   * spoofed, forwarded or relayed email, or one for another address, changes nothing. The body is never kept.
   */
  readCarrierEmail(input: { email?: unknown; thisProperty?: unknown }): PackageReply {
    return this.guarded(() => {
      const email = input.email as Partial<CarrierEmailInput> | undefined;
      if (!email || typeof email !== "object" || typeof email.from !== "string" || typeof email.subject !== "string" || typeof email.body !== "string") {
        return fail("Pass the email as from, subject and body (plain text), exactly as received.");
      }
      if (input.thisProperty !== undefined && typeof input.thisProperty !== "boolean") return fail("Give thisProperty as true or false.");
      const now = this.deps.now();
      const stamped = instant(email.receivedAt);
      const received = stamped && stamped.getTime() <= now.getTime() ? stamped : now;
      const timeZone = this.timeZone() ?? "UTC";
      const read = readCarrierEmail(
        { from: email.from, subject: email.subject, body: email.body, ...(typeof email.authentication === "string" ? { authentication: email.authentication } : {}) },
        localDay(received, timeZone),
      );
      if (!read.ok) return ok({ outcome: "refused", reason: read.reason, next: CARRIER_REFUSALS[read.reason] });
      const notice = read.notice;
      const id = noticeId(notice.carrier, notice.tracking);
      const supply = this.supply();
      const file = readPackages(this.root);
      const messageId = typeof email.messageId === "string" && email.messageId.trim() ? email.messageId.trim().slice(0, 200) : undefined;
      const known = file.notices?.[id];
      if (known && messageId && known.messageIds?.includes(messageId)) return ok({ outcome: "already-read", orderId: known.orderId ?? id });
      const carrier = CARRIER_NAMES[notice.carrier];
      const what = notice.shipper && notice.shipper !== carrier ? `the ${carrier} package from ${notice.shipper}` : `the ${carrier} package`;
      const property = readHubFile(this.root)?.property;
      const street = streetOf(property?.address ?? "") || "this property";
      // A Supply Core order whose number the notice shows: this package is that order's delivery.
      const matches = notice.orderNumbers.length
        ? supply.orders.filter((order) => (order.status === "placed" || order.status === "delivered") && order.orderNumber && notice.orderNumbers.includes(normalOrderNumber(order.orderNumber)))
        : [];
      const linked = known?.orderId ?? (matches.length === 1 ? matches[0]!.id : undefined);
      if (!known) {
        const where = addressMatch(notice.shipTo, property?.address);
        if (where === "mismatch") {
          return ok({ outcome: "refused", reason: "another-address", next: `That email is about ${what} going to another address, not ${street}, likely the host's own. Nothing was stored.` });
        }
        if (where === "unknown" && !linked && input.thisProperty !== true) {
          return ok({
            outcome: "awaiting-host",
            question: `Is ${what}${notice.expected ? ` expected ${dayWords(notice.expected.date)}` : ""} going to ${street}?`,
            next: "The email doesn't show the property's street or ZIP. Ask the host the question. Only if they say yes, call read_carrier_email again with the same email and thisProperty: true. Otherwise nothing is stored.",
          });
        }
      }
      const at = received.toISOString();
      const deliveredAt = notice.status === "delivered" ? stampInstant(notice.delivered, timeZone, received) : undefined;
      const entry: CarrierNotice = known ? { ...known } : { carrier: notice.carrier, tracking: notice.tracking, firstAt: at, lastAt: at, status: notice.status };
      const newer = !known || received.getTime() >= Date.parse(known.lastAt);
      // A delivered package stays delivered, unless the carrier then says it's going back.
      if (notice.status === "delivered" || notice.status === "returned" || (newer && entry.status !== "delivered")) entry.status = notice.status;
      if (notice.expected && (newer || !entry.expectedBy)) entry.expectedBy = notice.expected.date;
      if (deliveredAt && (!entry.deliveredAt || Date.parse(deliveredAt) < Date.parse(entry.deliveredAt))) entry.deliveredAt = deliveredAt;
      if (notice.leftAt) entry.leftAt = notice.leftAt;
      if (notice.shipper && !entry.shipper) entry.shipper = notice.shipper;
      if (linked) entry.orderId = linked;
      entry.firstAt = new Date(Math.min(Date.parse(entry.firstAt), received.getTime(), deliveredAt ? Date.parse(deliveredAt) : Infinity)).toISOString();
      if (newer) entry.lastAt = at;
      if (messageId) entry.messageIds = [...(entry.messageIds ?? []), messageId].slice(-20);
      let tell: string | undefined;
      if ((notice.status === "attempted" || notice.status === "returned") && !entry.problemTold) {
        tell = notice.status === "attempted"
          ? `${carrier} tried to deliver ${what.replace(`the ${carrier} package`, "the package")} at ${street} and couldn't. Check its tracking for what happens next.`
          : `${carrier} is sending ${what.replace(`the ${carrier} package`, "the package")} for ${street} back to the sender. Check its tracking.`;
        entry.problemTold = true;
      }
      const deliveryId = entry.orderId ?? id;
      const key = deliveryKey(deliveryId);
      file.notices = { ...(file.notices ?? {}), [id]: entry };
      // Registered, so the hours log logs its drop like any delivery check_packages listed.
      file.arrivals[key] ??= {};
      writePackages(this.root, file);
      const next: string[] = [];
      if (tell) next.push("Tell the host once, in tell.");
      let seenReply: Record<string, unknown> = {};
      if (deliveredAt) {
        const marked = this.markSeen({ orderId: deliveryId, how: "tracking", at: deliveredAt });
        if (!marked.isError) {
          const { orderId: _id, next: markedNext, ...rest } = marked.structured ?? {};
          seenReply = rest;
          next.push(typeof markedNext === "string" ? markedNext : "It's at the door: check_packages lists it under toBringIn until someone is set to bring it in.");
        }
        if (entry.orderId) next.push(`Also call mark_delivered for Supply Core order ${entry.orderId}.`);
      } else if (!tell) {
        next.push("check_packages lists it. If nothing confirms the drop by 9 PM on its day, the host hears about it.");
      }
      return ok({
        outcome: "recorded",
        orderId: deliveryId,
        carrier,
        status: entry.status,
        ...(entry.expectedBy ? { expectedBy: entry.expectedBy } : {}),
        ...(entry.orderId ? { supplyOrder: entry.orderId } : {}),
        ...seenReply,
        senderChecked: notice.auth === "pass",
        ...(tell ? { tell } : {}),
        ...(next.length ? { next: next.join(" ") } : {}),
      });
    });
  }

  /** The host's own settings, only as the host says. */
  saveSettings(input: { bringInHours?: unknown; person?: unknown }): PackageReply {
    return this.guarded(() => {
      if (input.bringInHours === undefined && input.person === undefined) return fail("Give bringInHours, person, or both.");
      const hours = input.bringInHours;
      if (hours !== undefined && (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > MAX_BRING_IN_HOURS)) return fail(`Give the hours as a whole number from 1 to ${MAX_BRING_IN_HOURS}.`);
      if (input.person !== undefined && input.person !== null) {
        const picked = this.pick(input.person);
        if ("problem" in picked) return fail(picked.problem);
      }
      const file: PackagesFile = readPackages(this.root);
      if (hours !== undefined) file.settings.bringInHours = hours as number;
      if (input.person === null) delete file.settings.person;
      else if (typeof input.person === "string") file.settings.person = input.person;
      writePackages(this.root, file);
      return ok({ settings: file.settings });
    });
  }
}

const desks = new Map<string, PackageDesk>();

/** One desk per property folder. */
export function packageDeskFor(root: string, deps: PackageDeps): PackageDesk {
  const existing = desks.get(root);
  if (existing) return existing;
  const desk = new PackageDesk(root, deps);
  desks.set(root, desk);
  return desk;
}

/** Forgets every desk, as a restart would. Tests use it. */
export function resetPackageDesks(): void {
  desks.clear();
}

/** "Friday, November 20" for a YYYY-MM-DD date. */
function dayWords(date: string): string {
  return new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
}

/** The host's alert for a package not seen by 9 PM (#250). The store and items only: no code, no phone, no tracking number. */
function notSeenText(label: string, delivery: Delivery, when: string): string {
  const shown = delivery.items.slice(0, MAX_ALERT_ITEMS);
  const more = delivery.items.length - shown.length;
  const items = shown.length ? ` (${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""})` : "";
  return `A package from ${delivery.store}${items} was expected at ${label} ${when}, and nothing confirmed it arrived by 9 PM. Check its tracking.`;
}

/** The property's local date of an instant, YYYY-MM-DD. */
function localDay(date: Date, timeZone: string): string {
  const { year, month, day } = zonedParts(date, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * The instant of a carrier's local delivery stamp. With no time: the email's own time on its day, else noon. Never
 * after the email arrived, since it can't be delivered later than the email saying so.
 */
function stampInstant(stamp: LocalStamp | undefined, timeZone: string, received: Date): string {
  if (!stamp) return received.toISOString();
  const [year, month, day] = stamp.date.split("-").map(Number) as [number, number, number];
  const [hour, minute] = (stamp.time ?? "12:00").split(":").map(Number) as [number, number];
  const when = !stamp.time && stamp.date === localDay(received, timeZone) ? received : zonedTimeToUtc({ year, month, day, hour, minute }, timeZone);
  return new Date(Math.min(when.getTime(), received.getTime())).toISOString();
}

const SENDERS_LINE = Object.entries(CARRIER_SENDERS)
  .map(([address, carrier]) => `${address} (${CARRIER_NAMES[carrier]})`)
  .join(", ");

/** read_carrier_email's next step for each refusal. Nothing changed in any of them. */
const CARRIER_REFUSALS: Record<CarrierRefusal, string> = {
  "not-a-carrier": `That email isn't from a carrier address Property Core reads, so nothing changed. It reads only ${SENDERS_LINE}.`,
  "failed-authentication": "That email failed its sender check, so it may not be from the carrier. Nothing changed. Tell the host to check the tracking on the carrier's own site.",
  forwarded: "That's a forwarded copy, so nothing changed. Pass the carrier's own email instead.",
  "not-a-notice": "That email isn't a shipping or delivery notice, so nothing changed.",
  "no-tracking": "I couldn't find a tracking number in that email, so nothing changed.",
};
