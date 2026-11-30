import type { GrantNote } from "../hub/grants";
import { readHubFile, type Stay } from "../hub/store";
import { busyTimes } from "../fixer-core/window";
import type { SensorEvent } from "../visits/events";
import { visitLogFor } from "../visits/store";
import { crewOf } from "./crew";

/**
 * Empty-house sensor alerts (#240): a thermostat or noise sensor the host connected through the lock partner went past
 * its limit. The line is in the visit log already (locks/eventLog.ts); this decides what the host hears. Once per
 * episode: a second alert from the same sensor within 12 hours, with no "back inside its limit" between, says nothing
 * new. When nobody is staying, the note offers the quick way in for someone local: `urgent_visit`.
 */

const HOLD_MS = 12 * 60 * 60_000;
/** How long an urgent visit's code works unless the host says otherwise. */
export const URGENT_HOURS = 2;

const fahrenheit = (celsius: number) => Math.round(celsius * 1.8 + 32);
const temp = (celsius: number) => `${Math.round(celsius * 10) / 10}°C (${fahrenheit(celsius)}°F)`;

/** A stay or owner block is on now, with the property's own check-in and checkout times. */
export function stayOnNow(stays: readonly Stay[], now: Date, input: { timeZone: string; checkInTime?: string; checkoutTime?: string }): boolean {
  const at = now.getTime();
  return busyTimes(stays, { timeZone: input.timeZone, ...(input.checkInTime ? { checkInTime: input.checkInTime } : {}), ...(input.checkoutTime ? { checkoutTime: input.checkoutTime } : {}), checkInBufferMinutes: 0 }).some((busy) => busy.start <= at && at < busy.end);
}

function reading(line: SensorEvent): string {
  if (line.reading === "noise") return `The ${line.device} heard noise over its limit`;
  const which = line.reading === "too-warm" ? "over" : "under";
  if (line.celsius !== undefined && line.limitCelsius !== undefined) return `The ${line.device} reads ${temp(line.celsius)}, ${which} its ${temp(line.limitCelsius)} limit`;
  if (line.celsius !== undefined) return `The ${line.device} reads ${temp(line.celsius)}, ${which} its limit`;
  return `The ${line.device} is ${line.reading === "too-warm" ? "too warm" : "too cold"}`;
}

/**
 * The host's note for one stored sensor line, or none. A "clear" after an alert the host heard says it's back inside
 * its limit. Never holds a code or a phone.
 */
export function sensorNotes(root: string, line: SensorEvent, now: Date): GrantNote[] {
  const lines = visitLogFor(root)
    .read()
    .filter((event): event is SensorEvent & { loggedAt: string } => event.type === "sensor" && event.device === line.device && event.id !== line.id && Date.parse(event.at) <= Date.parse(line.at))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const before = lines.at(-1);
  const recentAlert = before && before.reading !== "clear" && Date.parse(line.at) - Date.parse(before.at) <= HOLD_MS;
  if (line.reading === "clear") {
    return recentAlert ? [{ id: `sensor:clear:${line.id}`, text: `The ${line.device} is back inside its limit${line.celsius !== undefined ? `, at ${temp(line.celsius)}` : ""}.` }] : [];
  }
  if (recentAlert) return [];
  const hub = (() => {
    try {
      return readHubFile(root);
    } catch {
      return undefined;
    }
  })();
  const property = hub?.property;
  const timeZone = property?.timeZone;
  const occupied = timeZone ? stayOnNow(hub?.stays ?? [], now, { timeZone, ...(property?.checkInTime ? { checkInTime: property.checkInTime } : {}), ...(property?.checkoutTime ? { checkoutTime: property.checkoutTime } : {}) }) : false;
  const manager = crewOf(root).find((member) => member.role === "manager" && !member.removedAt);
  const what = reading(line);
  if (occupied) return [{ id: `sensor:alert:${line.id}`, urgent: true, text: `${what}. Guests are staying now, so check with them first.` }];
  const who = manager ? `${manager.name}, your manager, or someone else local` : "someone local";
  return [
    {
      id: `sensor:alert:${line.id}`,
      urgent: true,
      text: `${what}, and nobody is staying at the house. Want to send ${who} in? Tell me who and their mobile: they get their own door code for the next ${URGENT_HOURS} hours, and the visit is logged.`,
    },
  ];
}
