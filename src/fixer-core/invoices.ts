import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { localDateOf } from "../core/timezone";
import type { VisitRecord } from "../visits/derive";
import { crewVisit, repairVisit } from "../visits/events";
import type { Job } from "./store";

/**
 * Vendor invoices (#239), matched to the visits they bill before the host pays. Property Core never pays anyone: it
 * keeps what the invoice says and, each time it's asked, matches every billed date to that vendor's visit and says
 * how well the visit is backed up. Nothing here is saved about the match: like visit records, it's derived again
 * from the same lines, so a camera count that comes in later changes the answer.
 *
 * `invoices.jsonl` in the property's folder, append-only, mode 0600. An email's body is kept with each code the
 * property knows and every run of 4 or more digits taken out. A paid mark is the host's own record of paying.
 */

export const INVOICES_FILE = "invoices.jsonl";
/** The most lines one invoice can bill. */
export const MAX_INVOICE_LINES = 31;
export const MAX_INVOICE_BODY = 20_000;

export interface InvoiceLine {
  /** The service date the invoice bills, local YYYY-MM-DD. */
  date: string;
  cents: number;
  /** The invoice's own words for the line, cleaned, under 120 characters. */
  what?: string;
}

export interface InvoiceRecord {
  type: "invoice";
  id: string;
  /** When Property Core kept it. */
  at: string;
  proId: string;
  /** "email": the vendor's own email from their saved address. "host": the host's word (a paper bill, an app). */
  source: "email" | "host";
  email?: {
    from: string;
    subject: string;
    receivedAt: string;
    messageId?: string;
    /** A hash of the message id as received: the cleaned id loses its digits, and real ids are mostly digits. */
    messageIdHash?: string;
    bodyHash: string;
    body: string;
    /** The email's sender check, when the agent passed its Authentication-Results: "pass", or "unknown" without one. */
    sender: "pass" | "unknown";
  };
  /** The vendor's own invoice number or reference, letters, digits and dashes. */
  reference?: string;
  totalCents: number;
  lines: InvoiceLine[];
}

export interface InvoicePaidRecord {
  type: "paid";
  invoiceId: string;
  at: string;
  /** The billed dates that weren't verified when the host marked it paid, so the record shows they knew. */
  unverified?: string[];
}

/** An email that was not kept as an invoice, and why. No body. */
export interface InvoiceRefusedRecord {
  type: "refused";
  at: string;
  reason: "unknown-sender" | "failed-sender-check" | "forwarded" | "duplicate";
  from: string;
  bodyHash: string;
}

export type InvoiceFileLine = InvoiceRecord | InvoicePaidRecord | InvoiceRefusedRecord;

export function invoicesPath(root: string): string {
  return join(root, INVOICES_FILE);
}

export function readInvoiceLines(root: string): InvoiceFileLine[] {
  const path = invoicesPath(root);
  if (!existsSync(path)) return [];
  const out: InvoiceFileLine[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as InvoiceFileLine;
      if (parsed && (parsed.type === "invoice" || parsed.type === "paid" || parsed.type === "refused")) out.push(parsed);
    } catch {
      // A line cut short by a crash is skipped; every whole line still counts.
    }
  }
  return out;
}

/** Adds one line. Lines are never rewritten or removed. */
export function appendInvoiceLine(root: string, line: InvoiceFileLine): void {
  mkdirSync(root, { recursive: true });
  appendFileSync(invoicesPath(root), `${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** A forward or a relayed copy: never the vendor's own email. */
export function looksForwarded(subject: string, body: string): boolean {
  return /^\s*(fwd?|fw)\s*:/i.test(subject) || /-{2,}\s*forwarded message\s*-{2,}/i.test(body) || /^\s*begin forwarded message\s*:/im.test(body);
}

/**
 * Every money amount the text names, in cents, once each: "$480", "$480.00", "$1,240.50", "480.00 USD". Read on the
 * raw text, before digit runs are taken out, and kept only as numbers.
 */
export function moneyAmounts(text: string): number[] {
  const found = new Set<number>();
  const add = (whole: string, cents: string | undefined) => {
    const value = Number(whole.replace(/,/g, "")) * 100 + (cents ? Number(cents.padEnd(2, "0")) : 0);
    if (Number.isFinite(value)) found.add(value);
  };
  for (const m of text.matchAll(/\$\s?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?(?!\d)/g)) add(m[1]!, m[2]);
  for (const m of text.matchAll(/(?<![\d$.,])(\d{1,3}(?:,\d{3})*|\d+)\.(\d{2})\s?(?:usd|dollars)?(?![\d])/gi)) add(m[1]!, m[2]);
  return [...found];
}

/**
 * How well one billed date is backed up.
 *
 * - "verified": the visit happened as far as a machine can tell. Indoors, the lock: their own code (or the only
 *   unnamed code then) opened the door, or the lock was worked from outside close to their DONE, or a person was
 *   seen on a camera close to it. Outdoors (#239), a person was seen on a picked camera in the visit's hours.
 * - "own-word": only the vendor's own word (DONE, the visit page, a service notice): no lock or camera read it.
 * - "not-seen": the lock or the cameras were read, and nothing shows anyone came.
 * - "cant-tell": outdoors, nobody was seen but the camera was offline or kept no video, or no camera was read.
 * - "waiting": the visit's day isn't over, so its check isn't final.
 * - "no-visit": no visit by this vendor that day, or it was called off.
 * - "billed-before": the visit is already on an earlier invoice.
 */
export type LineStatus = "verified" | "own-word" | "not-seen" | "cant-tell" | "waiting" | "no-visit" | "billed-before";

export interface LineMatch {
  date: string;
  cents: number;
  what?: string;
  status: LineStatus;
  jobId?: string;
  visitId?: string;
  /** What the visit was expected to cost: the cost logged, else the estimate or usual price. */
  expectedCents?: number;
  /** How much the line is over that. */
  overCents?: number;
  /** The invoice this visit was billed on first, for "billed-before". */
  billedOn?: string;
  /** For the agent: what backs the line up, or doesn't, in one plain sentence. */
  why: string;
}

export interface InvoiceMatch {
  invoiceId: string;
  proId: string;
  reference?: string;
  totalCents: number;
  /** The lines add up to the total. */
  totalAdds: boolean;
  lines: LineMatch[];
  /** Every line verified, none over its expected price, none billed before, and the lines add up. */
  ready: boolean;
  paidAt?: string;
}

const localYmd = (iso: string, timeZone: string): string => {
  const d = localDateOf(new Date(iso), timeZone);
  return `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
};

/** The visit ids a job's booking made, by local day: one for a visit, one per workday for a crew. */
function visitsOfJob(job: Job, visits: ReadonlyMap<string, VisitRecord>, timeZone: string): { day: string; visitId: string }[] {
  if (job.crew) {
    const prefix = `crew:${job.id}:`;
    return [...visits.keys()].filter((id) => id.startsWith(prefix)).map((visitId) => ({ day: visitId.slice(prefix.length), visitId: crewVisit(job.id, visitId.slice(prefix.length)) }));
  }
  if (!job.booking) return [];
  return [{ day: localYmd(job.booking.from, timeZone), visitId: repairVisit(job.id) }];
}

/** How well a visit record backs up a billed date. */
export function visitEvidence(visit: VisitRecord | undefined): { status: LineStatus; why: string } {
  if (!visit) return { status: "own-word", why: "No visit record was kept for it, so only the vendor's word backs it up." };
  if (visit.kind === "outdoor") {
    const check = visit.outdoor;
    switch (check?.result) {
      case "seen":
        return { status: "verified", why: `Someone was seen on the ${check.seen[0]!.device} camera in the visit's hours.` };
      case "waiting":
        return { status: "waiting", why: "The visit's day isn't over yet, so its camera check isn't final." };
      case "camera-off":
        return { status: "cant-tell", why: "Nobody was seen, but a camera was offline for part of the visit, so it can't tell." };
      case "no-video":
        return { status: "cant-tell", why: "Nobody was seen, but the camera noted motion then without keeping video, so it can't tell." };
      case "not-seen":
        return { status: "not-seen", why: "Nobody was seen on the cameras in the visit's hours. A camera can miss someone, so this is weaker than a sighting." };
      default:
        return { status: "cant-tell", why: "No camera was being read then, so it can't tell." };
    }
  }
  const arrivedByLock = visit.arrival?.source === "lock" || visit.arrival?.source === "lock-unnamed";
  if (arrivedByLock) return { status: "verified", why: "Their code opened the door during the visit." };
  if (visit.departure?.lockCheck === "matched") return { status: "verified", why: "The door was locked from outside close to their DONE." };
  if (visit.departure?.cameraCheck === "seen") return { status: "verified", why: `Someone was seen on the ${visit.departure.camera?.device ?? "outdoor"} camera close to their DONE.` };
  if (visit.lock) return visit.departure ? { status: "own-word", why: "They said DONE, but the lock shows no entry by their code." } : { status: "not-seen", why: "The lock shows no entry by their code, and no DONE came." };
  if (visit.departure || visit.notices?.length) return { status: "own-word", why: "Only their own word backs it up: there's no connected lock or camera reading for it." };
  return { status: "own-word", why: "No lock or camera reads this visit, and no DONE came." };
}

/**
 * Every billed date of an invoice matched to that vendor's visit that day. Pure. `earlier` holds the invoices kept
 * before this one, so a visit billed twice is caught on the later invoice.
 */
export function matchInvoice(
  invoice: InvoiceRecord,
  context: { jobs: readonly Job[]; visits: ReadonlyMap<string, VisitRecord>; timeZone: string; earlier: readonly InvoiceRecord[]; paidAt?: string; expected: (job: Job) => number | undefined },
): InvoiceMatch {
  const { jobs, visits, timeZone } = context;
  const theirs = jobs.filter((job) => job.booking?.proId === invoice.proId);
  const claimed = new Map<string, string>();
  for (const earlier of context.earlier) {
    if (earlier.proId !== invoice.proId) continue;
    for (const line of matchDays(earlier, theirs, visits, timeZone)) if (line.visitId && !claimed.has(line.visitId)) claimed.set(line.visitId, earlier.reference ?? earlier.id);
  }
  const lines: LineMatch[] = [];
  for (const line of matchDays(invoice, theirs, visits, timeZone)) {
    const base = { date: line.date, cents: line.cents, ...(line.what ? { what: line.what } : {}) };
    if (!line.job || !line.visitId) {
      lines.push({ ...base, status: "no-visit", why: line.cancelled ? "That visit was called off." : "There's no visit by this vendor on that day." });
      continue;
    }
    const ids = { jobId: line.job.id, visitId: line.visitId };
    if (claimed.has(line.visitId)) {
      lines.push({ ...base, ...ids, status: "billed-before", billedOn: claimed.get(line.visitId)!, why: `That visit is already on invoice ${claimed.get(line.visitId)}.` });
      continue;
    }
    claimed.set(line.visitId, invoice.reference ?? invoice.id);
    const evidence = visitEvidence(visits.get(line.visitId));
    const expectedCents = context.expected(line.job);
    const overCents = expectedCents !== undefined && line.cents > expectedCents ? line.cents - expectedCents : undefined;
    lines.push({ ...base, ...ids, status: evidence.status, why: evidence.why, ...(expectedCents !== undefined ? { expectedCents } : {}), ...(overCents !== undefined ? { overCents } : {}) });
  }
  const totalAdds = lines.reduce((sum, line) => sum + line.cents, 0) === invoice.totalCents;
  const ready = totalAdds && lines.length > 0 && lines.every((line) => line.status === "verified" && line.overCents === undefined);
  return { invoiceId: invoice.id, proId: invoice.proId, ...(invoice.reference ? { reference: invoice.reference } : {}), totalCents: invoice.totalCents, totalAdds, lines, ready, ...(context.paidAt ? { paidAt: context.paidAt } : {}) };
}

/** Each line's job and visit that day: the first of the vendor's visits that day not already taken by a line before it. */
function matchDays(invoice: InvoiceRecord, theirs: readonly Job[], visits: ReadonlyMap<string, VisitRecord>, timeZone: string): (InvoiceLine & { job?: Job; visitId?: string; cancelled?: boolean })[] {
  const taken = new Set<string>();
  return invoice.lines.map((line) => {
    let cancelled = false;
    for (const job of theirs) {
      for (const visit of visitsOfJob(job, visits, timeZone)) {
        if (visit.day !== line.date || taken.has(visit.visitId)) continue;
        if (job.state === "cancelled") {
          cancelled = true;
          continue;
        }
        taken.add(visit.visitId);
        return { ...line, job, visitId: visit.visitId };
      }
    }
    return { ...line, ...(cancelled ? { cancelled } : {}) };
  });
}
