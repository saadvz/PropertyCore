import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../storage/atomicWrite";
import type { Order } from "../supply-core/store";
import { CARRIER_NAMES, type Carrier, type NoticeStatus } from "./carrierEmail";

/**
 * Package arrivals' record (#241): one `packages.json` in the property's folder, beside `supply.json`. It holds
 * only what this feature adds to a delivery: when it was seen and how, the bring-it-in visit, when it was
 * brought in, and which flags the host was already told. Expected deliveries are read from Supply Core's orders
 * on every call and never copied here. Never a door code.
 */

export const PACKAGES_FILE = "packages.json";

/** What confirmed the drop: the carrier's tracking, the host saying so, or the camera (#239). */
export type SeenHow = "tracking" | "host" | "camera";

/** Who may bring a package in: a saved person on the property in one of these roles. */
export type BringInRole = "cleaner" | "co-host" | "assistant";

export interface BringInVisit {
  /** E.164 phone of the person the host picked. */
  person: string;
  /** Their name as the people list had it when the visit was planned. */
  name?: string;
  role: BringInRole;
  plannedAt: string;
  /** The host's bring-in hours when it was planned, so a later change doesn't move this deadline. */
  hours?: number;
  /** On connected locks (#241): the host's OK to text this person their code, under ask. */
  codeYesAt?: string;
  /** The code text was marked to go, before the send; never sent a second time. */
  codeTextAt?: string;
  /** The send said it went. */
  codeTextSent?: boolean;
  /** Host notes about this visit's code already told, by kind. Never a code. */
  codeTold?: string[];
}

export interface Arrival {
  seen?: { at: string; how: SeenHow };
  /** The host was told it wasn't seen by end of day. */
  notSeenTold?: boolean;
  visit?: BringInVisit;
  broughtIn?: { at: string; startedAt?: string; note?: string };
  /** The host was told the bring-in is late. */
  lateTold?: boolean;
}

export interface PackageSettings {
  /** The host's own hours from the drop to when it should be inside, 1 to 72. */
  bringInHours?: number;
  /** The default bring-in person's phone. */
  person?: string;
}

/**
 * What the carrier's emails said about one package (#241), by its delivery id (`<carrier>:<tracking>`). Only the
 * fields read from the notices: never the email's body, never a door code.
 */
export interface CarrierNotice {
  carrier: Carrier;
  tracking: string;
  /** When the first notice for it arrived: the delivery's start, as an order's placing is. */
  firstAt: string;
  /** When the newest notice applied arrived. An older one read later doesn't move the status back. */
  lastAt: string;
  status: NoticeStatus;
  /** The carrier's latest expected day, local `YYYY-MM-DD`. */
  expectedBy?: string;
  deliveredAt?: string;
  leftAt?: string;
  shipper?: string;
  /** The Supply Core order this package is, when the notice showed its order number. Then it is that order's delivery. */
  orderId?: string;
  /** The host was told the carrier couldn't deliver it, or is sending it back. */
  problemTold?: boolean;
  /** The last notices read, by Message-ID, so one read twice changes nothing. */
  messageIds?: string[];
}

export interface PackagesFile {
  settings: PackageSettings;
  /** By delivery key: `supply:<orderId>` for a Supply Core order, `email:<carrier>:<tracking>` for a carrier notice's own. */
  arrivals: Record<string, Arrival>;
  /** Carrier notices from the host's email, by delivery id. */
  notices?: Record<string, CarrierNotice>;
  /** Random per property, set with the first bring-in visit: a helper's hours log key is keyed with it, never a plain hash of their phone. */
  salt?: string;
  /** Package drops seen on camera (#239) that matched no single expected delivery, by time, for the agent to ask about. */
  cameraSightings?: string[];
}

/** packages.json is there but isn't a readable record. Nothing is written over it. */
export class PackagesFileError extends Error {}

/** The key of a Supply Core order's delivery. */
export function supplyKey(orderId: string): string {
  return `supply:${orderId}`;
}

const NOTICE_ID = /^(ups|fedex|usps|amazon):[0-9A-Z-]{8,30}$/;

/** A carrier notice's own delivery id, as the tools take it in orderId. */
export function noticeId(carrier: Carrier, tracking: string): string {
  return `${carrier}:${tracking}`;
}

export function isNoticeId(id: string): boolean {
  return NOTICE_ID.test(id);
}

/** The arrivals key of a delivery id: a carrier notice's, or a Supply Core order's. */
export function deliveryKey(id: string): string {
  return isNoticeId(id) ? `email:${id}` : supplyKey(id);
}

/** The delivery id of an arrivals key. */
export function idOfKey(key: string): string {
  return key.replace(/^(supply|email):/, "");
}

/**
 * The deliveries carrier notices add that aren't a Supply Core order, shaped as orders so every listing, flag,
 * bring-in visit and hours row treats them the same. No items or money: only what the carrier said.
 */
export function noticeOrders(file: Pick<PackagesFile, "notices">): Order[] {
  return Object.entries(file.notices ?? {})
    .filter(([id, notice]) => isNoticeId(id) && !notice.orderId)
    .map(([id, notice]) => ({
      id,
      at: notice.firstAt,
      store: notice.shipper ?? CARRIER_NAMES[notice.carrier],
      items: [],
      totalCents: 0,
      chargedCents: 0,
      ...(notice.expectedBy ? { expectedBy: notice.expectedBy } : {}),
      ...(notice.deliveredAt ? { deliveredAt: notice.deliveredAt } : {}),
      source: "host" as const,
      approvedBy: "landlord" as const,
      status: notice.deliveredAt ? ("delivered" as const) : ("placed" as const),
    }));
}

/** The newest notice linked to a Supply Core order, if any. */
export function noticeFor(file: Pick<PackagesFile, "notices">, orderId: string): CarrierNotice | undefined {
  return Object.values(file.notices ?? {})
    .filter((notice) => notice.orderId === orderId)
    .sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt))[0];
}

/** The drop that counts for an order: a camera sighting over anything else, otherwise the earliest signal. */
export function effectiveSeen(order: Pick<Order, "deliveredAt">, arrival: Arrival | undefined): { at: string; how: SeenHow } | undefined {
  const tracking = order.deliveredAt ? { at: order.deliveredAt, how: "tracking" as const } : undefined;
  const own = arrival?.seen;
  if (own?.how === "camera" || !tracking) return own;
  if (!own) return tracking;
  return Date.parse(own.at) <= Date.parse(tracking.at) ? own : tracking;
}

export function readPackages(root: string): PackagesFile {
  const path = join(root, PACKAGES_FILE);
  if (!existsSync(path)) return { settings: {}, arrivals: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PackagesFileError(`The package arrivals record (${PACKAGES_FILE}) can't be read, so nothing was changed. Tell the host it needs a look before package arrivals can be used.`);
  }
  const file = raw as Partial<PackagesFile>;
  const object = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
  return {
    settings: object(file.settings) as PackageSettings,
    arrivals: object(file.arrivals) as Record<string, Arrival>,
    ...(file.notices && typeof file.notices === "object" && !Array.isArray(file.notices) ? { notices: file.notices } : {}),
    ...(typeof file.salt === "string" ? { salt: file.salt } : {}),
    ...(Array.isArray(file.cameraSightings) ? { cameraSightings: file.cameraSightings.filter((at): at is string => typeof at === "string" && Number.isFinite(Date.parse(at))) } : {}),
  };
}

export function writePackages(root: string, file: PackagesFile): void {
  writeJsonAtomic(join(root, PACKAGES_FILE), file);
}
