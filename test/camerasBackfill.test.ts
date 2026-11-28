import { describe, expect, it } from "vitest";
import { backfill } from "../src/cameras/backfill";
import { fakeCameraProvider } from "../src/cameras/fake";
import { memoryLog } from "../src/cameras/lines";

/** #239's gap fill: events Ring has that no webhook stored, read back from Ring's history. Fake provider only. */

const NOW = new Date("2026-11-28T22:00:00.000Z");
const front = { deviceId: "dev-aaa", name: "Front door", outdoor: true as const, pickedAt: "2026-11-25T23:38:00.000Z" };
const account = { tokens: { get: () => ({ access: "fake-access", refresh: "fake-refresh", expiresAt: NOW.getTime() + 3600_000 }), save: () => undefined } };

function setup() {
  const provider = fakeCameraProvider({ name: "ring", now: () => NOW });
  provider.cameras = [{ id: "dev-aaa", name: "Front door" }];
  const log = memoryLog(() => NOW);
  return { provider, log, run: () => backfill({ provider, account, log, cameras: [front], now: () => NOW }) };
}

describe("filling gaps from Ring's history", () => {
  it("stores what came after the pick as camera lines under the host's camera name, once", async () => {
    const { provider, log, run } = setup();
    provider.events.push(
      { id: "h-before", at: "2026-11-25T20:00:00.000Z", deviceId: "dev-aaa", kind: "motion" },
      { id: "h-1", at: "2026-11-26T15:06:59.000Z", deviceId: "dev-aaa", kind: "motion" },
      { id: "h-2", at: "2026-11-27T12:18:00.000Z", deviceId: "dev-aaa", kind: "ding" },
    );
    expect(await run()).toEqual({ stored: 2, failed: 0 });
    expect(log.read().map((line) => [line.id, line.type, line.device, line.kind])).toEqual([
      ["h-1", "camera", "Front door", "motion"],
      ["h-2", "camera", "Front door", "ding"],
    ]);
    expect(await run()).toEqual({ stored: 0, failed: 0 });
    expect(log.read()).toHaveLength(2);
  });

  it("leaves the last ten minutes to the webhook, and skips an event a webhook already stored under its own id", async () => {
    const { provider, log, run } = setup();
    log.append({ type: "camera", id: "req-webhook", at: "2026-11-28T15:16:47.000Z", device: "Front door", deviceId: "dev-aaa", provider: "ring", kind: "motion", label: "human" });
    provider.events.push(
      { id: "h-same", at: "2026-11-28T15:16:48.000Z", deviceId: "dev-aaa", kind: "motion" },
      { id: "h-later", at: "2026-11-28T16:43:28.000Z", deviceId: "dev-aaa", kind: "motion" },
      { id: "h-fresh", at: "2026-11-28T21:55:00.000Z", deviceId: "dev-aaa", kind: "motion" },
    );
    expect(await run()).toEqual({ stored: 1, failed: 0 });
    expect(log.read().map((line) => line.id)).toEqual(["req-webhook", "h-later"]);
  });

  it("counts a camera whose history couldn't be read, and stores nothing for it", async () => {
    const { provider, log } = setup();
    provider.history = async () => {
      throw new Error("Ring is down");
    };
    expect(await backfill({ provider, account, log, cameras: [front], now: () => NOW })).toEqual({ stored: 0, failed: 1 });
    expect(log.read()).toHaveLength(0);
  });
});
