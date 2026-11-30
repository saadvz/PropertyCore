import { zonedInstant } from "../../src/hub/calendar";
/**
 * The simulator's clock: a made-up time that only moves when a scenario moves it, and never backwards. The service
 * under simulation reads it as its own clock, so a week passes in as many steps as the scenario takes.
 */
export class SteppedClock {
  private at: number;

  constructor(
    start: string | Date,
    private readonly onMove: (now: Date) => void = () => undefined,
  ) {
    this.at = instant(start);
    this.onMove(this.now());
  }

  /** The current simulated time. A fresh Date each call, so nothing a caller does to it moves the clock. */
  now = (): Date => new Date(this.at);

  iso(): string {
    return this.now().toISOString();
  }

  /** Moves to a later time. Going back is refused: records written "later" would then be in the service's past. */
  set(to: string | Date): void {
    const next = instant(to);
    if (next < this.at) throw new Error(`The simulated clock can't go back from ${this.iso()} to ${new Date(next).toISOString()}.`);
    this.at = next;
    this.onMove(this.now());
  }

  advance(ms: number): void {
    this.set(new Date(this.at + ms));
  }
}

export function instant(value: string | Date): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Not a time: ${String(value)}`);
  return ms;
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** A local date and 24-hour time at a property, as an instant: `at("2027-03-15", "11:00", "America/New_York")`. Follows the zone's clock changes. */
export function localTime(day: string, time: string, timeZone: string): string {
  return zonedInstant(day, time, timeZone);
}
