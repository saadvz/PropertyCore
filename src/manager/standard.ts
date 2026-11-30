/**
 * The turnover standard (#240): what a turnover must meet, as data the host can change, never as rules in code. Until
 * a real management agreement is written down, the made-up standard below stands in for it. A real one replaces it
 * through `set_turnover_standard`, and every check is built again from the same records with the new numbers.
 */

export interface TurnoverStandard {
  /** What the host calls it, like "Made-up standard (test)" or "Lakeside management agreement, 2027". */
  name: string;
  /** The crew is in the house no later than this many minutes after the cleaning's expected start. */
  arriveWithinMinutes: number;
  /** The crew is on site at least this long: first named entry to the exit after DONE. */
  minMinutesOnSite: number;
  /** DONE comes with at least this many photos. 0: DONE alone is enough. */
  minPhotos: number;
  /** The crew is out at least this long before the next guest's check-in. 0: any time before it. */
  outBeforeCheckInMinutes: number;
  /** Every entry during the turnover is on a crew member's own code, so it's logged to a named person. */
  namedEntries: boolean;
  /** The house is locked from outside after DONE. */
  lockedAtExit: boolean;
}

/**
 * The made-up standard zakitka asked for on 29 Nov, so the check can be built before a real agreement exists. Plain
 * numbers a typical turnover would meet; nothing here comes from a real agreement.
 */
export const MADE_UP_STANDARD: Readonly<TurnoverStandard> = Object.freeze({
  name: "Made-up standard (test)",
  arriveWithinMinutes: 30,
  minMinutesOnSite: 90,
  minPhotos: 3,
  outBeforeCheckInMinutes: 30,
  namedEntries: true,
  lockedAtExit: true,
});

const LIMITS: Record<Exclude<keyof TurnoverStandard, "name" | "namedEntries" | "lockedAtExit">, [number, number]> = {
  arriveWithinMinutes: [0, 240],
  minMinutesOnSite: [0, 720],
  minPhotos: [0, 50],
  outBeforeCheckInMinutes: [0, 240],
};

/** A standard as the host or the record gives it, checked field by field. A field left out keeps `base`'s value. */
export function parseStandard(input: unknown, base: TurnoverStandard = MADE_UP_STANDARD): { ok: true; standard: TurnoverStandard } | { ok: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, reason: "Give the standard as its fields, like minMinutesOnSite: 120." };
  const raw = input as Record<string, unknown>;
  const known = new Set<string>(["name", "namedEntries", "lockedAtExit", ...Object.keys(LIMITS)]);
  const unknown = Object.keys(raw).filter((key) => !known.has(key));
  if (unknown.length) return { ok: false, reason: `The standard has no field ${unknown.join(", ")}.` };
  const out: TurnoverStandard = { ...base };
  if (raw.name !== undefined) {
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name || name.length > 80) return { ok: false, reason: "Give the standard a name of 1 to 80 characters." };
    // A name is shown to the host and kept in the record: no runs of digits that could be a code.
    if (/\d(?:[\s.\-_/]*\d){3,}/.test(name.replace(/\b(19|20)\d{2}\b/g, ""))) return { ok: false, reason: "Leave numbers out of the standard's name." };
    out.name = name;
  }
  for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    if (raw[key] === undefined) continue;
    const value = raw[key];
    const [min, max] = LIMITS[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return { ok: false, reason: `${key} is a whole number from ${min} to ${max}.` };
    out[key] = value;
  }
  for (const key of ["namedEntries", "lockedAtExit"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "boolean") return { ok: false, reason: `${key} is true or false.` };
    out[key] = raw[key] as boolean;
  }
  return { ok: true, standard: out };
}

/** The standard in plain words, for the host's read-back. */
export function standardWords(standard: TurnoverStandard): string[] {
  return [
    `Arrive within ${standard.arriveWithinMinutes} minutes of the cleaning's start.`,
    `At least ${standard.minMinutesOnSite} minutes on site.`,
    standard.minPhotos > 0 ? `DONE with at least ${standard.minPhotos} photo${standard.minPhotos === 1 ? "" : "s"}.` : "DONE, with or without photos.",
    standard.outBeforeCheckInMinutes > 0 ? `Out at least ${standard.outBeforeCheckInMinutes} minutes before the next check-in.` : "Out before the next check-in.",
    ...(standard.namedEntries ? ["Every entry on a crew member's own code."] : []),
    ...(standard.lockedAtExit ? ["Locked from outside after DONE."] : []),
  ];
}
