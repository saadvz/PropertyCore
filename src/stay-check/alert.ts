import { formatClockTime, formatTime } from "../core/timezone";
import type { Flag, Uncounted } from "./check";

/**
 * The night's alert text (#239): one message, every flag in it, in the property's time zone. Plain words, counts
 * only: no door code and no guest's name. The host-alert clock (src/hosted/hostAlerts.ts, #250) sends it.
 */

function sentence(flag: Flag, timeZone: string): string {
  const time = formatTime(new Date(flag.at), timeZone);
  switch (flag.kind) {
    case "people":
      return flag.basis === "booking" ? `${flag.peak} people on camera at ${time}, booked for ${flag.allowed}.` : `${flag.peak} people on camera at ${time}, and the house rules allow ${flag.allowed}.`;
    case "pets":
      return `${flag.peak > 1 ? `${flag.peak} animals` : "An animal"} on camera at ${time}, and the house rules say no pets.`;
    case "vehicles":
      return `${flag.peak} cars on camera at ${time}, and the house rules allow ${flag.allowed}.`;
    case "quiet":
      return `Noise at ${time} during quiet hours${flag.quietHours ? ` (${formatClockTime(flag.quietHours.start)} to ${formatClockTime(flag.quietHours.end)})` : ""}.`;
  }
}

const cameraName = (device: string) => (/camera$/i.test(device.trim()) ? device.trim() : `${device.trim()} camera`);

/** "the Front door camera", "the Front door and Driveway cameras". */
function onCameras(devices: string[]): string {
  if (devices.length === 1) return `the ${cameraName(devices[0]!)}`;
  const names = devices.map((device) => device.trim().replace(/\s*camera$/i, ""));
  return `the ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} cameras`;
}

/**
 * Camera events a rule needed that couldn't be counted, as the end of a sentence: the host can look for them in the
 * camera's own app. A rule break in them can't be seen here, so the night isn't called clean.
 */
export function uncountedText(uncounted: Uncounted, timeZone: string): string {
  const where = onCameras(uncounted.devices);
  const from = formatTime(new Date(uncounted.from), timeZone);
  const to = formatTime(new Date(uncounted.to), timeZone);
  if (uncounted.events === 1) return `a camera event at ${from} on ${where} couldn't be counted, so it wasn't checked. You can look for it in the camera's own app.`;
  const when = from === to ? `at ${from}` : `between ${from} and ${to}`;
  return `${uncounted.events} camera events ${when} on ${where} couldn't be counted, so they weren't checked. You can look for them in the camera's own app.`;
}

export function alertText(label: string, flags: Flag[], timeZone: string, uncounted?: Uncounted): string {
  const parts = flags.map((flag) => sentence(flag, timeZone));
  if (uncounted) {
    const rest = uncountedText(uncounted, timeZone);
    parts.push(`Also, ${rest}`);
  }
  const evidence = flags.find((flag) => flag.evidence)?.evidence;
  if (evidence) parts.push(`Clip: ${cameraName(evidence.device)}, ${formatTime(new Date(evidence.at), timeZone)}.`);
  return `Tonight at ${label}: ${parts.join(" ")}`;
}
