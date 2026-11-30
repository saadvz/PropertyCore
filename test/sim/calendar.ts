/**
 * A made-up booking calendar for a simulation: stays as local dates, served to the service as the iCal text a
 * booking site's calendar link returns. Names are never real guests.
 */
export interface SimStay {
  /** Stable across changes, so a moved stay is the same booking. */
  uid: string;
  /** Local dates, YYYY-MM-DD. The checkout date is the morning the guests leave. */
  checkIn: string;
  checkout: string;
  /** The event's title. "Reserved" is what Airbnb's link shows; "Not available" is a block. */
  summary?: string;
}

const compact = (day: string) => day.replace(/-/g, "");

export function calendarText(stays: readonly SimStay[]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Property Core//Simulated calendar//EN",
    ...stays.flatMap((stay) => ["BEGIN:VEVENT", `UID:${stay.uid}`, `DTSTART;VALUE=DATE:${compact(stay.checkIn)}`, `DTEND;VALUE=DATE:${compact(stay.checkout)}`, `SUMMARY:${stay.summary ?? "Reserved"}`, "END:VEVENT"]),
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

/** YYYY-MM-DD plus a number of days. */
export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Back-to-back or spaced stays from a first check-in: each entry is [nights, gap nights before the next]. */
export function staysFrom(first: string, plan: readonly (readonly [nights: number, gapAfter: number])[], prefix = "sim-stay"): SimStay[] {
  const stays: SimStay[] = [];
  let checkIn = first;
  plan.forEach(([nights, gap], index) => {
    const checkout = addDays(checkIn, nights);
    stays.push({ uid: `${prefix}-${index + 1}`, checkIn, checkout });
    checkIn = addDays(checkout, gap);
  });
  return stays;
}
