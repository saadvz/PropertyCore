/**
 * What a Booking.com email proves on its own (#263). Booking.com's new-booking email to a property
 * holds only the reservation number and the arrival day, both in its subject, like
 * "Booking.com - New booking! (3007400341, Sunday, August 2, 2020)". Its checkout, times and guest count
 * live in the extranet. Booking.com also relays messages, a guest's or a hijacked account's, from the
 * same `noreply@booking.com`, signed, so a passing sender check doesn't say Booking.com wrote the text.
 * So this reads only the subject's fixed form, and the Other path checks the agent's fields against it.
 * Pure. See docs/superpowers/specs/2026-11-29-vrbo-bookingcom-readers-design.md.
 */

export interface BookingComNotice {
  kind: "confirmed";
  /** Booking.com's reservation number. */
  reference: string;
  /** The arrival day, YYYY-MM-DD. */
  checkIn: string;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)";
const MONTH = "(january|february|march|april|may|june|july|august|september|october|november|december)";
/** US order: "Sunday, August 2, 2020". UK order: "Sunday, 2 August 2020". */
const US = new RegExp(`^${WEEKDAY},\\s+${MONTH}\\s+(\\d{1,2}),\\s+(\\d{4})$`, "i");
const UK = new RegExp(`^${WEEKDAY},?\\s+(\\d{1,2})\\s+${MONTH},?\\s+(\\d{4})$`, "i");
const NEW_BOOKING = /^booking\.com\s+-\s+new booking!\s+\((\d{8,12}),\s*(.+)\)$/i;
/** A subject or display name for a relayed message, never Booking.com's own booking notice. */
const MESSAGE = /\bnew message\b|\bmessage from\b|\bthrough booking\.com\b|^(?:re|fw|fwd)\s*:/i;

/** The new-booking notice's number and arrival day, when the subject is exactly that notice. */
export function readBookingComNotice(subject: string): BookingComNotice | undefined {
  const head = NEW_BOOKING.exec(subject.trim().replace(/\s+/g, " "));
  if (!head) return undefined;
  const day = arrival(head[2]!.trim());
  return day ? { kind: "confirmed", reference: head[1]!, checkIn: day } : undefined;
}

/** True when a Booking.com email is a relayed message: its subject, or its From's display name, says so. */
export function bookingComMessage(from: string, subject: string): boolean {
  const display = from.replace(/<[^<>]*>\s*$/, "").replace(/["']/g, "").trim();
  return MESSAGE.test(subject.trim()) || /\bthrough booking\.com\s*$/i.test(display);
}

function arrival(text: string): string | undefined {
  const us = US.exec(text);
  const uk = us ? undefined : UK.exec(text);
  const [monthName, dayText, yearText] = us ? [us[1]!, us[2]!, us[3]!] : uk ? [uk[2]!, uk[1]!, uk[3]!] : [];
  if (!monthName) return undefined;
  const month = MONTHS.indexOf(monthName.toLowerCase());
  const date = new Date(Date.UTC(Number(yearText), month, Number(dayText)));
  if (month < 0 || date.getUTCMonth() !== month) return undefined;
  return date.toISOString().slice(0, 10);
}
