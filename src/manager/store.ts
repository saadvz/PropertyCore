import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../storage/atomicWrite";
import { MADE_UP_STANDARD, parseStandard, type TurnoverStandard } from "./standard";

/**
 * The house manager's record (#240): `manager.json` in the property's folder. It holds the host's turnover standard
 * (the made-up one until the host saves their own) and which expected visits were urgent visits to an empty house.
 * The manager and crew themselves are standing people in door-locks.json. Holds no code and no phone.
 */

export const MANAGER_FILE = "manager.json";

export interface UrgentLink {
  /** The expected visit (oversight.json) made for it. */
  visitId: string;
  savedAt: string;
  /** What sent them, in plain words, like "Hall thermostat too cold". No digits run. */
  reason?: string;
  /** The sensor line in the visit log that set it off, when there was one. */
  sensorEventId?: string;
}

export interface ManagerFile {
  /** Absent: the made-up standard. */
  standard?: TurnoverStandard;
  standardSavedAt?: string;
  urgent?: UrgentLink[];
}

/** manager.json is there but isn't a readable record. Nothing is written over it. */
export class ManagerFileError extends Error {}

export function readManager(root: string): ManagerFile {
  const path = join(root, MANAGER_FILE);
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    raw = undefined;
  }
  const unreadable = () => new ManagerFileError(`The house manager record (${MANAGER_FILE}) can't be read, so nothing was changed. Tell the host it needs a look.`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw unreadable();
  const file = raw as Record<string, unknown>;
  const out: ManagerFile = {};
  if (file.standard !== undefined) {
    const parsed = parseStandard(file.standard);
    if (!parsed.ok) throw unreadable();
    out.standard = parsed.standard;
    if (typeof file.standardSavedAt === "string") out.standardSavedAt = file.standardSavedAt;
  }
  if (file.urgent !== undefined) {
    if (!Array.isArray(file.urgent) || !file.urgent.every((item) => item && typeof item === "object" && typeof (item as UrgentLink).visitId === "string" && typeof (item as UrgentLink).savedAt === "string")) throw unreadable();
    out.urgent = file.urgent as UrgentLink[];
  }
  return out;
}

export function writeManager(root: string, file: ManagerFile): void {
  writeJsonAtomic(join(root, MANAGER_FILE), file);
}

/** The standard the check uses now: the host's, else the made-up one. */
export function standardOf(file: ManagerFile): TurnoverStandard {
  return file.standard ?? { ...MADE_UP_STANDARD };
}
