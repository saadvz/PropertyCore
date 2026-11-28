import type { AccountRef, CameraProvider } from "./adapter";
import type { PickedCamera } from "./accounts";
import { isCameraEvent, type CameraEventLine, type EventLog, type StoredLine } from "./lines";

/**
 * The gap fill (#239): events a webhook never stored, read back from the provider's event history. Per picked camera,
 * it asks for what came after the camera's last stored event (or its pick, when nothing is stored yet) and stores each
 * one as a camera line, as a webhook would have. Events from the last few minutes are left to the webhook, and one at
 * the same camera, kind and time as a stored line is the same event under the history's own id, so it isn't stored
 * twice. History carries no Smart Alerts label, so a filled motion event is counted as plain motion.
 */

/** Recent enough that the webhook may still be on its way. */
export const FILL_SETTLE_MS = 10 * 60_000;
/** A webhook's time and the history's time for one event can differ by a little. */
const SAME_EVENT_MS = 5_000;

export interface BackfillDeps {
  provider: CameraProvider;
  account: AccountRef;
  log: EventLog;
  cameras: readonly PickedCamera[];
  now(): Date;
}

export interface BackfillRun {
  stored: number;
  /** Cameras whose history couldn't be read this time. */
  failed: number;
}

export async function backfill(deps: BackfillDeps): Promise<BackfillRun> {
  const before = deps.now().getTime() - FILL_SETTLE_MS;
  let stored = 0;
  let failed = 0;
  for (const camera of deps.cameras) {
    const lines = deps.log.read().filter(isCameraEvent).filter((line) => line.deviceId === camera.deviceId);
    const last = lines.reduce((latest, line) => Math.max(latest, Date.parse(line.at)), Date.parse(camera.pickedAt));
    if (!Number.isFinite(last) || last >= before) continue;
    let events;
    try {
      events = await deps.provider.history(deps.account, camera.deviceId, new Date(last).toISOString());
    } catch {
      failed += 1;
      continue;
    }
    for (const event of [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
      const at = Date.parse(event.at);
      if (event.deviceId !== camera.deviceId || !Number.isFinite(at) || at <= last || at >= before) continue;
      if (lines.some((line) => line.kind === event.kind && Math.abs(Date.parse(line.at) - at) <= SAME_EVENT_MS)) continue;
      const line: CameraEventLine = {
        type: "camera",
        id: event.id,
        at: new Date(at).toISOString(),
        device: camera.name,
        deviceId: camera.deviceId,
        provider: deps.provider.name,
        kind: event.kind,
        ...(event.label ? { label: event.label } : {}),
      };
      if (deps.log.append(line)) {
        stored += 1;
        lines.push(line as StoredLine & CameraEventLine);
      }
    }
  }
  return { stored, failed };
}
