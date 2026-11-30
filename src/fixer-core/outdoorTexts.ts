import type { OutdoorCheck } from "../visits/derive";
import { clockText } from "../visits/wording";
import { firstName } from "./texts";

/**
 * Outdoor visits (#239): what the vendor and the host are told. Kept apart from `texts.ts` so the wording pass can
 * read it in one place. Never a door code: an outdoor visit has none.
 *
 * The cameras can say someone was there, never who. And nobody seen is weaker than someone seen: Ring keeps no
 * video for some motion events, and a camera can miss a person at the far side of a yard. Every host line says so
 * when it matters.
 */

const clock = (iso: string, timeZone: string) => clockText(iso, timeZone);

/** "Tue, Dec 1, 9 to 11 AM" style, from the shared visit wording. */
export type When = string;

/** check_fixes' routineVisits line for an outdoor item: nothing for the agent to do. */
export const OUTDOOR_ROUTINE_NEXT = "Fixer Core books this outdoor visit on its own when it comes due and checks it on the cameras.";

/** The heads-up to a vendor who texts on the line: the schedule made the visit, and they can move it. */
export function outdoorVisitText(f: { proName: string; what: string; street: string; when: When }): string {
  return `Hi ${firstName(f.proName)}, ${f.what.toLowerCase()} at ${f.street} is on ${f.when}. No door code is needed: the work is outside. If that time doesn't work, reply with another day and time.`;
}

/** The cameras that read the span, by name, for a host line. */
function cameraWords(names: readonly string[]): string {
  if (names.length === 0) return "the outdoor cameras";
  if (names.length === 1) return `the ${names[0]} camera`;
  return `the ${names.slice(0, -1).join(", ")} and ${names.at(-1)} cameras`;
}

/**
 * The end-of-day note for an outdoor visit nobody was seen at (#239). Only sent when the check is final and not
 * "seen". It always says what the camera can and can't tell.
 */
export function outdoorNotSeenNote(f: { proName: string; what: string; when: When; check: OutdoorCheck; done: boolean; cameras: readonly string[]; timeZone: string }): string {
  const head = `${f.what} with ${f.proName} was due ${f.when}.`;
  const said = f.done ? ` ${f.proName} said it was done.` : ` No DONE came from ${f.proName}.`;
  const where = cameraWords(f.check.offline?.length ? f.check.offline : f.cameras);
  switch (f.check.result) {
    case "camera-off":
      return `${head} Nobody was seen, but ${where} ${f.check.offline && f.check.offline.length > 1 ? "were" : "was"} offline for part of that time, so I can't tell whether they came.${said}`;
    case "no-video":
      return `${head} Nobody was seen, but ${where} noted motion ${f.check.noVideo === 1 ? "once" : `${f.check.noVideo} times`} then without keeping video, so I can't tell whether they came.${said}`;
    case "no-camera":
      return `${head} No camera was being read then, so I can't tell whether they came.${said}`;
    default:
      return `${head} Nobody was seen on ${where} between ${clock(f.check.from, f.timeZone)} and ${clock(f.check.until, f.timeZone)}.${said} A camera can miss someone at the far side of a yard, so check before you pay for this visit.`;
  }
}

/** The agent's line for one outdoor visit's check, for list_visits and check_fixes. */
export function outdoorCheckSentence(check: OutdoorCheck, timeZone: string): string {
  switch (check.result) {
    case "seen": {
      const first = check.seen[0]!;
      const when = check.lastSeen ? `from ${clock(first.at, timeZone)} to ${clock(check.lastSeen.at, timeZone)}` : `at ${clock(first.at, timeZone)}`;
      return `Someone was seen on the ${first.device} camera ${when}. That supports the visit; it can't say who it was, or when they arrived and left.${check.alsoExpected?.length ? ` ${check.alsoExpected.join(" and ")} ${check.alsoExpected.length === 1 ? "was" : "were"} also expected then, so it may have been them.` : ""}`;
    }
    case "waiting":
      return "Nobody seen yet. The check is final at the end of the day.";
    case "camera-off":
      return "Nobody seen, but a camera was offline in that time, so it can't tell.";
    case "no-video":
      return `Nobody seen, but the camera noted motion ${check.noVideo === 1 ? "once" : `${check.noVideo} times`} without keeping video, so it can't tell.`;
    case "no-camera":
      return "No camera was being read, so it can't tell.";
    default:
      return "Nobody was seen on the cameras in that time. A camera can miss someone, so this is weaker than a sighting.";
  }
}
