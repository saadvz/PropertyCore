import { readBookingEmails, rebuildBookings } from "../hub/bookingEmails";
import { formatWhen, zonedInstant } from "../hub/calendar";
import type { HubProperty } from "../hub/store";
import { guestStays, readGuestCodes, type GuestStay } from "../locks/guestCodes";
import type { FactText, GuestFactTopic } from "./facts";
import { lateCheckoutFor, type GuestMessageRecord } from "./store";

/**
 * Arrival messages (#242): for each upcoming stay, a draft of the message the host sends before the guest
 * arrives, built from the house facts and house rules in the host's own words and the stay's own dates and
 * times. Pure, but for reading the property's files. Nothing here is sent to a guest: the host approves the
 * draft and pastes it into the booking site, with the door code from their private link in place of the
 * placeholder. A draft never holds a door code. See docs/superpowers/specs/2026-11-29-arrival-drafts-design.md.
 */

/** A stay's draft is due this long before check-in: 9 AM two days ahead for a 4 PM check-in is close enough, and simpler. */
export const ARRIVAL_LEAD_MS = 48 * 3600_000;
/**
 * Past check-in, a stay still gets its draft for this long, so a booking made after the check-in time (a late
 * same-day booking) is covered. Longer than that, the guest is in, and nothing is drafted.
 */
export const ARRIVAL_LATE_MS = 12 * 3600_000;

/** The topics an arrival message is made of, in the order it reads. "other" facts answer questions; they aren't sent unasked. */
export const ARRIVAL_TOPICS = ["check_in", "wifi", "parking", "trash", "checkout", "area"] as const satisfies readonly GuestFactTopic[];
/** The ones a guest needs to get in and settle. With nothing saved for one, the agent asks the host before the draft is shown. */
export const ARRIVAL_NEEDS = ["check_in", "wifi", "parking", "checkout"] as const satisfies readonly GuestFactTopic[];

const LINE_LABELS: Record<(typeof ARRIVAL_TOPICS)[number], string> = {
  check_in: "Getting in",
  wifi: "Wifi",
  parking: "Parking",
  trash: "Trash",
  checkout: "Before you leave",
  area: "Nearby",
};

/** Where the guest's door code comes from, as the draft's placeholder says it. */
export type CodeSource = "guest-code" | "host";

/** The placeholder lines. Square brackets, no digits: the host swaps them for the code as they paste. */
export const CODE_PLACEHOLDER: Record<CodeSource, string> = {
  "guest-code": "[paste the door code from your private link]",
  host: "[add the guest's door code]",
};

/** One stay's arrival message as it's drafted now. */
export interface ArrivalStay {
  /** The stay's key, as guest codes name it: a booking's confirmation code, or cal:<check-in>:<checkout>. */
  key: string;
  checkIn: string;
  checkout: string;
  /** "the guest on 12–15 Dec". Never a name from an email. */
  label: string;
  source: GuestStay["source"];
  /** "HH:MM" when the booking email or the host's usual times say it; else unknown, and the draft says the date only. */
  checkInTime?: string;
  checkoutTime?: string;
  /** Check-in as an instant, for timing (the usual 4 PM when no time is known). */
  from: string;
  until: string;
  guests?: number;
}

export interface DraftInput {
  stay: ArrivalStay;
  timeZone: string;
  nickname?: string;
  /** The host's facts, house rules as topic "rules". */
  facts: readonly FactText[];
  code: CodeSource;
}

export interface ArrivalDraft {
  text: string;
  /** The arrival topics with no saved fact, that a guest needs. */
  missing: GuestFactTopic[];
  /** The check-in or checkout time isn't known. */
  missingTimes: ("check-in time" | "checkout time")[];
}

function on(ymd: string, timeZone: string): string {
  // Noon, so the zone's offset can't move the date.
  return formatWhen(zonedInstant(ymd, "12:00", timeZone), timeZone).day;
}

function at(ymd: string, hm: string, timeZone: string): string {
  return formatWhen(zonedInstant(ymd, hm, timeZone), timeZone).time;
}

/** One line from the host's words: a fact over several lines is kept as they wrote it. */
const line = (label: string, text: string) => `${label}: ${text.trim()}`;

/**
 * The arrival message for one stay, in the host's words. Only saved facts and rules go in it, and the stay's
 * own dates and times; a time nobody gave is left out rather than guessed. The door code is a placeholder.
 */
export function arrivalDraft(input: DraftInput): ArrivalDraft {
  const { stay, timeZone } = input;
  const fact = (topic: GuestFactTopic) => input.facts.find((item) => item.topic === topic)?.text.trim();
  const rules = input.facts.filter((item) => item.topic === "rules").map((item) => item.text.trim()).filter(Boolean);
  const checkIn = stay.checkInTime ? `Check-in is from ${at(stay.checkIn, stay.checkInTime, timeZone)} on ${on(stay.checkIn, timeZone)}` : `Check-in is on ${on(stay.checkIn, timeZone)}`;
  const checkout = stay.checkoutTime ? `checkout is by ${at(stay.checkout, stay.checkoutTime, timeZone)} on ${on(stay.checkout, timeZone)}` : `checkout is on ${on(stay.checkout, timeZone)}`;
  const parts: string[] = [
    input.nickname?.trim() ? `Hi, and welcome! Here's everything you need for your stay at ${input.nickname.trim()}.` : "Hi, and welcome! Here's everything you need for your stay.",
    `${checkIn}, and ${checkout}.`,
  ];
  const details: string[] = [];
  const getIn = fact("check_in");
  if (getIn) details.push(line(LINE_LABELS.check_in, getIn));
  details.push(`Door code: ${CODE_PLACEHOLDER[input.code]}`);
  for (const topic of ARRIVAL_TOPICS) {
    if (topic === "check_in" || topic === "area") continue;
    const text = fact(topic);
    if (text) details.push(line(LINE_LABELS[topic], text));
  }
  parts.push(details.join("\n"));
  if (rules.length) parts.push(["House rules:", ...rules.map((rule) => `- ${rule}`)].join("\n"));
  const area = fact("area");
  if (area) parts.push(line(LINE_LABELS.area, area));
  parts.push("If anything comes up, just message me here. Enjoy your stay!");
  return {
    text: parts.join("\n\n"),
    missing: ARRIVAL_NEEDS.filter((topic) => !fact(topic)),
    missingTimes: [...(stay.checkInTime ? [] : ["check-in time" as const]), ...(stay.checkoutTime ? [] : ["checkout time" as const])],
  };
}

/** When a stay's draft is due, as an instant: two days before check-in. */
export function arrivalDueAt(stay: Pick<ArrivalStay, "from">): number {
  return Date.parse(stay.from) - ARRIVAL_LEAD_MS;
}

/** True while the stay's draft is due: from two days before check-in until 12 hours after it (and never after checkout). */
export function arrivalDue(stay: Pick<ArrivalStay, "from" | "until">, now: Date): boolean {
  const t = now.getTime();
  return t >= arrivalDueAt(stay) && t < Date.parse(stay.from) + ARRIVAL_LATE_MS && t < Date.parse(stay.until);
}

/** What makes a told draft out of date: the stay's dates and the times the draft states. */
export function arrivalFingerprint(stay: Pick<ArrivalStay, "key" | "checkIn" | "checkout" | "checkInTime" | "checkoutTime">): string {
  return [stay.key, stay.checkIn, stay.checkout, stay.checkInTime ?? "", stay.checkoutTime ?? ""].join("|");
}

/**
 * Every upcoming stay, oldest check-in first, from the same list guest codes use (#262, #285): each booking in the
 * booking-email log that isn't cancelled, and each calendar stay no booking email covers, never a block. Times are
 * the booking email's, else the host's usual ones, with any late checkout the host allowed. A stay whose times
 * nobody gave is timed on 4 PM and 11 AM only for when its draft is due.
 */
export function arrivalStays(root: string, property: HubProperty, records: readonly GuestMessageRecord[], now: Date): ArrivalStay[] {
  const timeZone = property.timeZone;
  if (!timeZone) return [];
  const bookings = [...rebuildBookings(readBookingEmails(root)).values()].filter((booking) => !booking.cancelled);
  return guestStays(root, { now, timeZone, ...(property.checkInTime ? { checkInTime: property.checkInTime } : {}), ...(property.checkoutTime ? { checkoutTime: property.checkoutTime } : {}) }).map((stay) => {
    const booking = bookings.find((item) => item.checkIn === stay.checkIn && item.checkout === stay.checkout);
    const checkInTime = booking?.checkInTime ?? property.checkInTime;
    const checkoutTime = lateCheckoutFor(records, stay.checkout) ?? booking?.checkoutTime ?? property.checkoutTime;
    return {
      key: stay.key,
      checkIn: stay.checkIn,
      checkout: stay.checkout,
      label: stay.label,
      source: stay.source,
      ...(checkInTime ? { checkInTime } : {}),
      ...(checkoutTime ? { checkoutTime } : {}),
      from: stay.window.from,
      until: stay.window.until,
      ...(booking?.guests !== undefined ? { guests: booking.guests } : {}),
    };
  });
}

/**
 * Where this stay's door code comes from: the stay's own guest code when guest codes are on here and the host chose
 * automatic, or ask and said yes for this stay; else the host adds it.
 */
export function codeSourceFor(root: string, key: string, guestCodesOn: boolean): CodeSource {
  if (!guestCodesOn) return "host";
  let file;
  try {
    file = readGuestCodes(root);
  } catch {
    return "host";
  }
  if (file.mode === "automatic") return "guest-code";
  if (file.mode === "ask" && file.stays[key]?.yesAt) return "guest-code";
  return "host";
}

/**
 * How a host-alert note names the stay: "the stay from Thursday, Dec 10 to Saturday, Dec 12". Not the guest-code label
 * ("10–12 Dec"): the alert guard (#250) joins digits split by a dash, and would read it as a code.
 */
export function noteLabel(stay: Pick<ArrivalStay, "checkIn" | "checkout">, timeZone: string): string {
  return `the stay from ${on(stay.checkIn, timeZone)} to ${on(stay.checkout, timeZone)}`;
}

/** How a note names the stay's check-in: "today at 4:00 PM", or "Friday, Dec 12 at 4:00 PM". */
export function checkInWords(stay: ArrivalStay, timeZone: string, now: Date): string {
  const day = on(stay.checkIn, timeZone);
  const when = day === formatWhen(now.toISOString(), timeZone).day ? "today" : day;
  return stay.checkInTime ? `${when} at ${at(stay.checkIn, stay.checkInTime, timeZone)}` : when;
}
