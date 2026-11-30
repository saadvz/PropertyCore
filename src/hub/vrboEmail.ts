/**
 * Reads a Vrbo instant-booking email, the host's copy (#263). Only this one kind: its layout is known
 * from real emails (a host's 2019 printout and a 2020 parser's plain-text pattern). Changes,
 * cancellations and accepted requests aren't, so they stay on the Other path with the host's yes.
 *
 * Vrbo sends guests' inquiries from the same address, with the guest's name as the display name, so the
 * sender proves nothing on its own. Only the subject's fixed start does, read from the end because the
 * guest's name sits in the middle. Pure: no network, no files.
 * See docs/superpowers/specs/2026-11-29-vrbo-bookingcom-readers-design.md.
 */

import { readDateRange, type BookingEmailInput, type GuestCount, type ParsedBookingEmail } from "./airbnbEmail";
import { senderAddress, VRBO_SENDERS } from "./bookingSources";

export type VrboRefusal = "not-vrbo" | "guest-message" | "not-a-reservation" | "no-code" | "no-dates" | "dates-disagree";

export type VrboParse = { ok: true; parsed: ParsedBookingEmail } | { ok: false; reason: VrboRefusal };

const MAX_NIGHTS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?";
/** "Instant Booking from <guest>: Jun 16 through 26 - Vrbo #1400235". The last ": <dates> - Vrbo #<n>" wins. */
const SUBJECT = new RegExp(
  `^instant booking from\\s+.+:\\s*(${MONTH}\\s+\\d{1,2}\\s*(?:through|thru|to|-|–|—)\\s*(?:${MONTH}\\s+)?\\d{1,2})\\s*[-–—]\\s*(?:vrbo|vrbo\\.com|homeaway)\\s*#\\s*(\\d{4,12})(?:ha)?\\s*$`,
  "i",
);
/**
 * Subjects of emails that carry a guest's own words: an inquiry, a reply, a forward or a message. Vrbo
 * sends inquiries from the very address its bookings come from.
 */
const GUEST_SUBJECT = /^(?:(?:re|fw|fwd)\s*:|inquiry\b|message from\b|new message\b)|\bsent you a message\b|\bnew message\b|\binquiry (?:from|for)\b/i;
const CONFIRMED = /\byour booking is confirmed\b/i;
const RESERVATION_ID = /\bHA-[A-Z0-9]{6}\b/;
const LABEL = (name: string) => new RegExp(`^${name}\\s*:?\\s*(.*)$`, "i");
const DATES_LABEL = LABEL("dates");
const GUESTS_LABEL = LABEL("guests");
const RESERVATION_LABEL = LABEL("reservation id");
const PROPERTY_LABEL = LABEL("property");
const ARRIVAL = new RegExp(`\\barrival on\\s+(${MONTH}\\s+\\d{1,2},?\\s+\\d{4})\\s+and departure on\\s+(${MONTH}\\s+\\d{1,2},?\\s+\\d{4})`, "i");

/** True when the sender's address is one of Vrbo's own reservation senders, exactly. A display name counts for nothing. */
export function fromVrbo(from: string): boolean {
  const address = senderAddress(from);
  return address !== undefined && VRBO_SENDERS.includes(address);
}

/** True when a Vrbo email's subject says it carries a guest's words, not Vrbo's notice of a booking. */
export function vrboGuestSubject(subject: string): boolean {
  return GUEST_SUBJECT.test(subject.trim());
}

export function parseVrboEmail(email: BookingEmailInput, now: Date): VrboParse {
  if (!fromVrbo(email.from)) return { ok: false, reason: "not-vrbo" };
  const subject = email.subject.trim().replace(/\s+/g, " ");
  if (vrboGuestSubject(subject)) return { ok: false, reason: "guest-message" };
  const head = SUBJECT.exec(subject);
  if (!head) return { ok: false, reason: "not-a-reservation" };
  const text = email.body.replace(/\r\n?/g, "\n");
  if (!CONFIRMED.test(text)) return { ok: false, reason: "not-a-reservation" };
  const lines = text.split("\n").map((line) => line.trim());

  const reservation = labeled(lines, RESERVATION_LABEL);
  const code = reservation ? RESERVATION_ID.exec(reservation)?.[0] : undefined;
  if (!code) return { ok: false, reason: "no-code" };

  const received = email.receivedAt && !Number.isNaN(Date.parse(email.receivedAt)) ? new Date(email.receivedAt) : now;
  const datesLine = labeled(lines, DATES_LABEL);
  const stay = datesLine ? readDateRange(datesLine, received) : {};
  if (!stay.checkIn || !stay.checkout) return { ok: false, reason: "no-dates" };
  const checkIn = stay.checkIn.date;
  const checkout = stay.checkout.date;
  const nights = (Date.parse(`${checkout}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / DAY_MS;
  if (nights < 1 || nights > MAX_NIGHTS) return { ok: false, reason: "no-dates" };
  const statedNights = /(\d{1,3})\s+nights?\b/i.exec(datesLine!)?.[1];
  if (statedNights && Number(statedNights) !== nights) return { ok: false, reason: "dates-disagree" };

  // The subject's days, which carry no year, have to be the Dates line's.
  const subjectDays = monthDays(head[1]!.replace(/\s*(?:through|thru|to|–|—)\s*/i, " - "));
  if (!subjectDays || subjectDays.from !== checkIn.slice(5) || subjectDays.to !== checkout.slice(5)) return { ok: false, reason: "dates-disagree" };
  // So does the sentence about arrival and departure, where the email has it.
  const sentence = ARRIVAL.exec(text.replace(/\s+/g, " "));
  if (sentence && (isoDay(sentence[1]!) !== checkIn || isoDay(sentence[2]!) !== checkout)) return { ok: false, reason: "dates-disagree" };

  // The property number in the body, when there, is the subject's.
  const propertyLine = labeled(lines, PROPERTY_LABEL);
  const propertyNumber = propertyLine ? /#?\s*(\d{4,12})/.exec(propertyLine)?.[1] : undefined;
  if (propertyNumber && propertyNumber !== head[2]) return { ok: false, reason: "not-a-reservation" };

  const guestsLine = labeled(lines, GUESTS_LABEL);
  const guests = guestsLine ? guestsOf(guestsLine) : undefined;
  return {
    ok: true,
    parsed: {
      kind: "confirmed",
      platform: "vrbo",
      confirmationCode: code,
      listing: `Vrbo #${head[2]}`,
      checkIn: { date: checkIn },
      checkout: { date: checkout },
      ...(guests ? { guests } : {}),
    },
  };
}

/** The value of a label: on its own line ("Dates Jun 16-26, 2019", "Dates: ...") or on the next non-empty line. */
function labeled(lines: readonly string[], label: RegExp): string | undefined {
  for (let i = 0; i < lines.length; i++) {
    const match = label.exec(lines[i]!);
    if (!match) continue;
    const rest = match[1]!.trim();
    if (rest) return rest;
    const next = lines.slice(i + 1).find((line) => line !== "");
    return next;
  }
  return undefined;
}

/** "Jun 16 - 26" or "Dec 28 - Jan 2" as MM-DD on each side. */
function monthDays(text: string): { from: string; to: string } | undefined {
  const match = new RegExp(`^(${MONTH})\\s+(\\d{1,2})\\s*-\\s*(?:(${MONTH})\\s+)?(\\d{1,2})$`, "i").exec(text.trim());
  if (!match) return undefined;
  const start = MONTHS.indexOf(match[1]!.slice(0, 3).toLowerCase());
  const end = match[3] ? MONTHS.indexOf(match[3].slice(0, 3).toLowerCase()) : start;
  if (start < 0 || end < 0) return undefined;
  const md = (month: number, day: string) => `${String(month + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
  return { from: md(start, match[2]!), to: md(end, match[4]!) };
}

/** "Jun 16, 2019" as 2019-06-16. */
function isoDay(text: string): string | undefined {
  const match = new RegExp(`^(${MONTH})\\s+(\\d{1,2}),?\\s+(\\d{4})$`, "i").exec(text.trim());
  if (!match) return undefined;
  const month = MONTHS.indexOf(match[1]!.slice(0, 3).toLowerCase());
  const date = new Date(Date.UTC(Number(match[3]), month, Number(match[2])));
  return month < 0 || date.getUTCMonth() !== month ? undefined : date.toISOString().slice(0, 10);
}

/** "2 adults, 1 child", with infants and pets when listed. Vrbo counts adults and children as guests. */
function guestsOf(text: string): GuestCount | undefined {
  const count = (re: RegExp) => Number(re.exec(text)?.[1] ?? "0");
  const adults = count(/(\d+)\s+adults?\b/i);
  const children = count(/(\d+)\s+(?:child|children|kids?)\b/i);
  const infants = count(/(\d+)\s+(?:infants?|babies|baby)\b/i);
  const pets = count(/(\d+)\s+(?:pets?|dogs?|cats?)\b/i);
  const total = adults + children;
  if (total < 1 || total > 50) return undefined;
  return { adults, children, infants, total, ...(pets > 0 ? { pets } : {}) };
}
