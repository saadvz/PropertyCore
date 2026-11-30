import { addressDomain, senderAddress } from "../hub/bookingSources";
import { authVerdict, type AuthVerdict } from "../hub/emailAuth";

/**
 * Carrier notices in the host's email (#241): a UPS, FedEx, USPS or Amazon shipping email the host's agent read
 * and passed as received. Pure: it reads the carrier, the tracking number, where the package stands, the dates and
 * where it is going, and keeps nothing else. The body is never stored.
 *
 * Emails are untrusted. Only the exact carrier addresses below are read, as the booking-email reader reads only the
 * exact saved sender (#269): a display name, a forward from the host, a relay through another address or an email
 * whose sender check failed changes nothing. Formats are modelled on public examples, listed in
 * docs/superpowers/specs/2026-11-29-carrier-notices-design.md.
 */

export type Carrier = "ups" | "fedex" | "usps" | "amazon";

export const CARRIER_NAMES: Record<Carrier, string> = { ups: "UPS", fedex: "FedEx", usps: "USPS", amazon: "Amazon" };

/** The carriers' own notice addresses, exactly. Nothing else is read as a carrier notice. */
export const CARRIER_SENDERS: Readonly<Record<string, Carrier>> = {
  "mcinfo@ups.com": "ups",
  "pkginfo@ups.com": "ups",
  "trackingupdates@fedex.com": "fedex",
  "auto-reply@usps.com": "usps",
  "shipment-tracking@amazon.com": "amazon",
  "order-update@amazon.com": "amazon",
};

/** Where the package stands, as the notice says. */
export type NoticeStatus = "shipped" | "out-for-delivery" | "delivered" | "delayed" | "attempted" | "returned";

export interface CarrierEmailInput {
  from: string;
  subject: string;
  body: string;
  messageId?: string;
  receivedAt?: string;
  /** The topmost Authentication-Results header, when the agent's mail connector shows it. */
  authentication?: string;
}

/** A local date (YYYY-MM-DD) at the property, with a 24-hour HH:MM time when the notice gave one. */
export interface LocalStamp {
  date: string;
  time?: string;
}

export interface ShipTo {
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
}

export interface ParsedNotice {
  carrier: Carrier;
  /** UPS, FedEx and USPS: the tracking number without spaces. Amazon: the order number, since its emails show no tracking number. */
  tracking: string;
  status: NoticeStatus;
  expected?: LocalStamp;
  delivered?: LocalStamp;
  /** Where the carrier left it, in a few words ("front door or porch"). */
  leftAt?: string;
  /** Who sent it, when the notice names them. */
  shipper?: string;
  /** Order and reference numbers the notice shows, to match a Supply Core order. */
  orderNumbers: string[];
  shipTo?: ShipTo;
  auth: AuthVerdict;
}

export type CarrierRefusal = "not-a-carrier" | "failed-authentication" | "forwarded" | "not-a-notice" | "no-tracking";

export type CarrierParse = { ok: true; notice: ParsedNotice } | { ok: false; reason: CarrierRefusal };

/** The carrier this exact sender address belongs to. A display name never counts. */
export function carrierOf(from: string): Carrier | undefined {
  const address = senderAddress(from);
  return address ? CARRIER_SENDERS[address] : undefined;
}

const FORWARDED = /^-{2,}\s*forwarded message\s*-{2,}|^begin forwarded message:|^-+\s*original message\s*-+/im;
const FORWARD_SUBJECT = /^\s*(fwd?|fw)\s*:/i;

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Reads one carrier email. `today` is the property's local date when the email arrived, for dates without a year. */
export function readCarrierEmail(email: CarrierEmailInput, today: string): CarrierParse {
  const carrier = carrierOf(email.from);
  if (!carrier) return { ok: false, reason: "not-a-carrier" };
  const auth = typeof email.authentication === "string" ? authVerdict(email.authentication, addressDomain(senderAddress(email.from)!)) : "unknown";
  if (auth === "fail") return { ok: false, reason: "failed-authentication" };
  const subject = email.subject.replace(/\s+/g, " ").trim();
  const body = email.body.replace(/\r\n?/g, "\n");
  if (FORWARD_SUBJECT.test(subject) || FORWARDED.test(body)) return { ok: false, reason: "forwarded" };
  const lines = body.split("\n").map((line) => line.replace(/\s+/g, " ").trim());
  const status = statusOf(subject, lines);
  if (!status) return { ok: false, reason: "not-a-notice" };
  const tracking = trackingOf(carrier, subject, body);
  if (!tracking) return { ok: false, reason: "no-tracking" };
  const expected = status === "out-for-delivery" ? { date: today } : expectedOf(subject, lines, today);
  const delivered = status === "delivered" ? deliveredOf(subject, lines, today) : undefined;
  const leftAt = status === "delivered" ? leftAtOf(subject, lines) : undefined;
  const shipper = carrier === "amazon" ? "Amazon" : shipperOf(lines);
  const shipTo = shipToOf(lines, body);
  const orderNumbers = orderNumbersOf(carrier, subject, body);
  return {
    ok: true,
    notice: {
      carrier,
      tracking,
      status,
      ...(expected ? { expected } : {}),
      ...(delivered ? { delivered } : {}),
      ...(leftAt ? { leftAt } : {}),
      ...(shipper ? { shipper } : {}),
      orderNumbers,
      ...(shipTo ? { shipTo } : {}),
      auth,
    },
  };
}

/** The package's state. Failure words come first: a "we tried to deliver" email also names its delivery day. */
function statusOf(subject: string, lines: string[]): NoticeStatus | undefined {
  const s = subject.toLowerCase();
  const text = `${s}\n${lines.join("\n").toLowerCase()}`;
  if (/returned to (the )?(shipper|sender)|return to sender|being returned/.test(text)) return "returned";
  if (/(we|carrier) tried to deliver|delivery attempt(ed)?|attempted delivery|sorry we missed you|notice left|unable to deliver|could ?n[o']t (be )?deliver/.test(text)) return "attempted";
  if (/\bdelivered\b/.test(s) && !/(scheduled|expected|will be) (for )?deliver/.test(s)) return "delivered";
  if (/^delivered\b|^your (package|item|shipment) (was|has been) delivered|^actual delivery\b|^delivered on\b/m.test(text)) return "delivered";
  if (/out for delivery|on (fedex|ups) vehicle for delivery|on its way to you today/.test(text)) return "out-for-delivery";
  if (/\bdelay(ed)?\b|running late|new (estimated |expected )?delivery date|rescheduled/.test(text)) return "delayed";
  if (/shipped|scheduled (for )?delivery|expected delivery|estimated delivery|arriving|on (its|the) way|in transit|label created|shipment (information|details)/.test(text)) return "shipped";
  return undefined;
}

function digitsOnly(text: string): string {
  return text.replace(/\s+/g, "");
}

function trackingOf(carrier: Carrier, subject: string, body: string): string | undefined {
  const text = `${subject}\n${body}`;
  if (carrier === "amazon") return /\b\d{3}-\d{7}-\d{7}\b/.exec(text)?.[0];
  if (carrier === "ups") {
    const found = /\b1Z(?:\s?[0-9A-Z]){16}\b/i.exec(text)?.[0];
    return found ? digitsOnly(found).toUpperCase() : undefined;
  }
  const labelled = /(?:tracking (?:number|no\.?|id|#)|shipment)\s*:?\s*((?:\d[ ]?){12,22})\b/i.exec(text)?.[1];
  const value = labelled ? digitsOnly(labelled) : undefined;
  if (carrier === "fedex") {
    if (value && [12, 15, 20, 22].includes(value.length)) return value;
    return /\b(\d{12}|\d{15})\b/.exec(text)?.[1];
  }
  if (value && value.length >= 20 && value.length <= 22) return value;
  const bare = /\b9\d(?:\s?\d){18,20}\b/.exec(text)?.[0];
  return bare ? digitsOnly(bare) : undefined;
}

const pad = (n: number) => String(n).padStart(2, "0");

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A year for a month and day printed without one: the one that puts it nearest the email's day. */
function nearestYear(month: number, day: number, today: string): number {
  const year = Number(today.slice(0, 4));
  const options = [year - 1, year, year + 1].map((y) => ({ y, distance: Math.abs(Date.parse(`${y}-${pad(month)}-${pad(day)}`) - Date.parse(today)) }));
  return options.sort((a, b) => a.distance - b.distance)[0]!.y;
}

function validDate(year: number, month: number, day: number): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const iso = `${year}-${pad(month)}-${pad(day)}`;
  const d = new Date(`${iso}T12:00:00Z`);
  return d.getUTCMonth() + 1 === month && d.getUTCDate() === day ? iso : undefined;
}

/** The first date in a piece of text: 11/20/2026, 11/20, November 20, 2026, Nov 20, today, tomorrow, or a weekday. */
export function dateIn(text: string, today: string): string | undefined {
  const t = text.toLowerCase();
  const numeric = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(t);
  const named = new RegExp(`\\b(${MONTHS.map((m) => m.slice(0, 3)).join("|")})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`).exec(t);
  const relative = /\b(today|tonight|tomorrow)\b/.exec(t);
  const weekday = new RegExp(`\\b(${WEEKDAYS.join("|")})\\b`).exec(t);
  const candidates: { index: number; date: string | undefined }[] = [];
  if (numeric) {
    const month = Number(numeric[1]);
    const day = Number(numeric[2]);
    const year = numeric[3] ? (numeric[3].length === 2 ? 2000 + Number(numeric[3]) : Number(numeric[3])) : nearestYear(month, day, today);
    candidates.push({ index: numeric.index, date: validDate(year, month, day) });
  }
  if (named) {
    const month = MONTHS.findIndex((m) => m.startsWith(named[1]!)) + 1;
    const day = Number(named[2]);
    const year = named[3] ? Number(named[3]) : nearestYear(month, day, today);
    candidates.push({ index: named.index, date: validDate(year, month, day) });
  }
  if (relative) candidates.push({ index: relative.index, date: relative[1] === "tomorrow" ? addDays(today, 1) : today });
  // A weekday alone is the next one on or after the email's day; next to a full date, the date wins.
  if (weekday && !numeric && !named) {
    const want = WEEKDAYS.indexOf(weekday[1]!);
    const have = new Date(`${today}T12:00:00Z`).getUTCDay();
    candidates.push({ index: weekday.index, date: addDays(today, (want - have + 7) % 7) });
  }
  return candidates.filter((c) => c.date).sort((a, b) => a.index - b.index)[0]?.date;
}

/** The first clock time in a piece of text, as 24-hour HH:MM: 2:14 PM, 2:14pm, 10:10 am, 14:14. */
export function timeIn(text: string): string | undefined {
  const twelve = /\b(\d{1,2}):(\d{2})\s*([ap])\.?\s?m\b\.?/i.exec(text);
  if (twelve) {
    let hour = Number(twelve[1]) % 12;
    if (twelve[3]!.toLowerCase() === "p") hour += 12;
    const minute = Number(twelve[2]);
    return hour < 24 && minute < 60 ? `${pad(hour)}:${pad(minute)}` : undefined;
  }
  const plain = /\b([01]?\d|2[0-3]):([0-5]\d)\b/.exec(text);
  return plain ? `${pad(Number(plain[1]))}:${plain[2]}` : undefined;
}

/** The text after a label on its line, or on the next line when the label stands alone. */
function labelled(lines: string[], label: RegExp): string | undefined {
  for (let i = 0; i < lines.length; i++) {
    const match = label.exec(lines[i]!);
    if (!match) continue;
    const rest = lines[i]!.slice(match.index + match[0].length).replace(/^[\s:–-]+/, "").trim();
    if (rest) return rest;
    const next = lines.slice(i + 1).find((line) => line !== "");
    if (next) return next;
  }
  return undefined;
}

const EXPECTED_LABEL = /\b(new (?:estimated |expected )?delivery date|scheduled delivery(?: date)?|estimated delivery(?: date)?|expected delivery(?: date| by)?|delivery date|estimated arrival|arriving|arrives|now arriving)\b/i;

function expectedOf(subject: string, lines: string[], today: string): LocalStamp | undefined {
  const from = labelled(lines, EXPECTED_LABEL) ?? (EXPECTED_LABEL.test(subject) ? subject.slice(EXPECTED_LABEL.exec(subject)!.index) : undefined);
  if (!from) return undefined;
  const date = dateIn(from, today);
  if (!date) return undefined;
  const time = timeIn(from);
  return { date, ...(time ? { time } : {}) };
}

const DELIVERED_LABEL = /\b(delivered on|delivered at|actual delivery|delivery date|delivered)\b/i;

function deliveredOf(subject: string, lines: string[], today: string): LocalStamp | undefined {
  for (const line of lines) {
    const match = DELIVERED_LABEL.exec(line);
    if (!match) continue;
    const rest = line.slice(match.index);
    const date = dateIn(rest, today);
    if (!date) continue;
    const time = timeIn(rest);
    return { date, ...(time ? { time } : {}) };
  }
  const value = labelled(lines, /^(actual delivery|delivered on|delivered)\b/i);
  const date = value ? dateIn(value, today) : undefined;
  if (date) {
    const time = timeIn(value!);
    return { date, ...(time ? { time } : {}) };
  }
  const fromSubject = dateIn(subject, today);
  return fromSubject ? { date: fromSubject } : undefined;
}

const PLACES = /\b(front door(?: or porch|\/porch)?|front porch|porch|back door|side door|garage|mailbox|parcel locker|mail ?room|front desk|reception(?:ist)?|leasing office|neighbou?r)\b/i;

function leftAtOf(subject: string, lines: string[]): string | undefined {
  for (const text of [subject, ...lines]) {
    if (!/\b(left|delivered|location|item delivered)\b/i.test(text)) continue;
    const place = PLACES.exec(text)?.[0];
    if (place) return place.toLowerCase().replace("/porch", " or porch");
  }
  return undefined;
}

/** A short shipper name with no long numbers in it, or nothing. */
function cleanName(value: string | undefined): string | undefined {
  const name = value?.replace(/[<>"]/g, "").replace(/\s+/g, " ").trim();
  if (!name || name.length > 60 || /\d{4,}|@|https?:/i.test(name)) return undefined;
  return name;
}

function shipperOf(lines: string[]): string | undefined {
  return cleanName(labelled(lines, /^(shipper|shipped from|shipped by|sent by|merchant|seller)\b/i));
}

const SHIP_TO_LABEL = /^(ship to|shipping to|shipped to|deliver(?:y|ing)? to|delivery address|delivery location|scheduled delivery location)\b\s*:?/i;
/** FedEx's bare "To TEANECK, NJ, US": capitals only, so a sentence starting "To track…" is never an address. */
const FEDEX_TO = /^To ([A-Z][A-Z .'-]*, [A-Z]{2}\b.*)$/;
/** A label line ("Shipper: …") ends a block address. */
const NEXT_LABEL = /^[A-Za-z][A-Za-z ()#.]*:/;
const STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR".split(" "));
const STREET = /\b(\d{1,6})\s+([a-z0-9][a-z0-9 .'-]*?)\s*(?:,|$)/i;
const CITY_STATE = /([a-z][a-z .'-]*?),\s*([a-z]{2})\b(?:,?\s*us\b)?/i;
const ZIP = /(?:^|[\s,])(\d{5})(?:-\d{4})?\b/;

function shipToOf(lines: string[], body: string): ShipTo | undefined {
  let text: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const fedex = FEDEX_TO.exec(lines[i]!);
    if (fedex) {
      text = fedex[1];
      break;
    }
    const match = SHIP_TO_LABEL.exec(lines[i]!);
    if (!match) continue;
    const rest = lines[i]!.slice(match[0].length).trim();
    // A block label ("Ship To:") with the address on the next lines, up to a blank line or the next label.
    const block: string[] = [];
    for (const line of lines.slice(i + 1, i + 4)) {
      if (line === "" || NEXT_LABEL.test(line)) break;
      block.push(line);
    }
    text = rest || block.join(", ");
    if (text) break;
  }
  // USPS: "... on November 20, 2026 in TEANECK, NJ 07666."
  text ??= /\bin ([A-Z][A-Za-z .'-]+, [A-Z]{2} \d{5}(?:-\d{4})?)\b/.exec(body)?.[1];
  if (!text) return undefined;
  // A person's name before a dash or the first comma is not the address: keep from the first number or city.
  const out: ShipTo = {};
  const street = STREET.exec(text);
  if (street && !/^\d{5}$/.test(street[1]!)) out.street = `${street[1]} ${street[2]!.trim()}`.toLowerCase();
  const cityState = CITY_STATE.exec(street ? text.slice(street.index + street[0].length) : text);
  if (cityState && STATES.has(cityState[2]!.toUpperCase())) {
    out.city = cityState[1]!.replace(/^.*[—–-]\s*/, "").trim().toLowerCase();
    out.state = cityState[2]!.toUpperCase();
  }
  const zip = ZIP.exec(text.slice(street ? street.index + street[0].length : 0))?.[1];
  if (zip) out.zip = zip;
  return Object.keys(out).length ? out : undefined;
}

function orderNumbersOf(carrier: Carrier, subject: string, body: string): string[] {
  const text = `${subject}\n${body}`;
  const found = new Set<string>();
  for (const match of text.matchAll(/\b\d{3}-\d{7}-\d{7}\b/g)) found.add(match[0]);
  for (const match of text.matchAll(/\b(?:order (?:number|no\.?|#)|reference(?: number)?(?:\(s\))?|ref(?:erence)?\s*#|purchase order(?: number)?)\s*:?\s*#?\s*([A-Z0-9][A-Z0-9-]{2,29})\b/gi)) {
    found.add(match[1]!);
  }
  if (carrier !== "amazon") for (const value of [...found]) if (/^1Z/i.test(value)) found.delete(value);
  return [...found].map(normalOrderNumber);
}

/** An order number as compared: no spaces or #, upper case. */
export function normalOrderNumber(value: string): string {
  return value.replace(/[\s#]/g, "").toUpperCase();
}

/**
 * Whether the notice's address is the property's: "match" on its ZIP or street, "mismatch" when it shows a
 * different ZIP, street or town, "unknown" when it shows none, or only the property's town (the host may live there).
 */
export function addressMatch(shipTo: ShipTo | undefined, propertyAddress: string | undefined): "match" | "mismatch" | "unknown" {
  if (!shipTo || !propertyAddress) return "unknown";
  const parts = propertyAddress.split(",").map((part) => part.trim());
  const zip = ZIP.exec(propertyAddress)?.[1];
  const street = STREET.exec(parts[0] ?? "");
  const city = parts[1]?.toLowerCase();
  if (shipTo.zip && zip) return shipTo.zip === zip ? (shipTo.street && street && !sameStreet(shipTo.street, street) ? "mismatch" : "match") : "mismatch";
  if (shipTo.street && street) return sameStreet(shipTo.street, street) ? "match" : "mismatch";
  if (shipTo.city && city) return shipTo.city === city ? "unknown" : "mismatch";
  return "unknown";
}

function sameStreet(shipTo: string, property: RegExpExecArray): boolean {
  const [number, word] = shipTo.split(" ");
  return number === property[1] && word === property[2]!.trim().split(" ")[0]!.toLowerCase();
}
