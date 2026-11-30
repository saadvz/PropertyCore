import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SteppedClock } from "./clock";
import { assertNetworkBlocked, assertNotHosted, assertTempFolder, assertTestPhone, redactor, SimSafetyError } from "./safety";
import { simWorld, type SimWorld } from "./world";

/** The simulator's own guards: what stops a run before it could reach a real person or the hosted service. */

/** A real-looking number, built at run time so no file in the public tree holds one. */
const OUTSIDE = ["+1201", "5550142"].join("");
const SLOW_MS = 120_000;
const SLOW = { timeout: SLOW_MS };
let w: SimWorld | undefined;
afterEach(() => {
  w?.close();
  w = undefined;
});

describe("the simulator's safety checks", () => {
  it("takes only 555 test numbers", () => {
    expect(() => assertTestPhone("+15555550142")).not.toThrow();
    for (const phone of [OUTSIDE, "+44" + "2079460000", "5555550142", ""]) expect(() => assertTestPhone(phone)).toThrow(SimSafetyError);
  });

  it("refuses a shell that looks like the hosted service or holds real credentials", () => {
    expect(() => assertNotHosted({ PATH: "/usr/bin", HOME: "/home/someone" })).not.toThrow();
    for (const name of ["RAILWAY_ENVIRONMENT", "RAILWAY_SERVICE_ID", "RAILWAY_VOLUME_MOUNT_PATH", "TOURCORE_HOME", "SEAM_API_KEY", "RING_CLIENT_SECRET", "CAMERA_TOKEN_KEY", "CLEANER_CORE_PIN_KEY"]) {
      expect(() => assertNotHosted({ [name]: "set" }), name).toThrow(SimSafetyError);
    }
  });

  it("keeps its records under the temporary folder", () => {
    expect(() => assertTempFolder(join(tmpdir(), "sim-123"))).not.toThrow();
    for (const root of ["/data", "/home/someone/tourcore-data", tmpdir()]) expect(() => assertTempFolder(root)).toThrow(SimSafetyError);
  });

  it("finds the network blocked under the test runner", async () => {
    await expect(assertNetworkBlocked()).resolves.toBeUndefined();
    // The same call, made directly: refused before it leaves this computer.
    await expect(fetch("https://example.com/")).rejects.toThrow(/Tests may not call/);
  });

  it("hides every code value, the longest first", () => {
    const short = ["48", "21"].join("");
    const long = `${short}99`;
    const hide = redactor(() => [short, long, "12"]);
    expect(hide(`Your code is ${long}, not ${short}. Room 12.`)).toBe("Your code is [code], not [code]. Room 12.");
  });

  it("never moves the clock back", () => {
    const clock = new SteppedClock("2026-12-04T15:00:00.000Z");
    clock.advance(60_000);
    expect(clock.iso()).toBe("2026-12-04T15:01:00.000Z");
    expect(() => clock.set("2026-12-04T15:00:00.000Z")).toThrow(/can't go back/);
  });
});

describe("a simulated service", () => {
  it("stops the run when anything would text a number that isn't a 555 test number", SLOW, async () => {
    w = await simWorld({ start: "2026-12-04T15:00:00.000Z" });
    await expect(w.m.sms.sendSms({ to: OUTSIDE, from: "+15555550150", body: "hello" } as never)).rejects.toThrow(SimSafetyError);
    await expect(w.textFrom(OUTSIDE, "YES")).rejects.toThrow(SimSafetyError);
    expect(w.texts()).toEqual([]);
  });

  it("runs in a temporary folder, on its own clock, and puts the wall clock back when it closes", SLOW, async () => {
    const realBefore = Date.now();
    w = await simWorld({ start: "2031-03-01T12:00:00.000Z" });
    expect(() => assertTempFolder(w!.m.app.root)).not.toThrow();
    // Code that reads the time on its own agrees with the service's clock while the simulation runs.
    expect(new Date().toISOString()).toBe("2031-03-01T12:00:00.000Z");
    await w.runUntil("2031-03-01T13:00:00.000Z", { stepMinutes: 30 });
    expect(new Date().toISOString()).toBe("2031-03-01T13:00:00.000Z");
    expect(w.m.hosted().now().toISOString()).toBe("2031-03-01T13:00:00.000Z");
    w.close();
    w = undefined;
    expect(Math.abs(Date.now() - realBefore)).toBeLessThan(SLOW_MS);
  });

  it("runs a planned event at its own time, between the steps, and refuses one planned in the past", SLOW, async () => {
    w = await simWorld({ start: "2026-12-04T15:00:00.000Z" });
    const seen: string[] = [];
    w.at("2026-12-04T15:07:00.000Z", "seven past", () => void seen.push(w!.clock.iso()));
    w.at("2026-12-04T15:30:00.000Z", "on a step", () => void seen.push(w!.clock.iso()));
    const rounds = await w.runUntil("2026-12-04T16:00:00.000Z", { stepMinutes: 15 });
    expect(seen).toEqual(["2026-12-04T15:07:00.000Z", "2026-12-04T15:30:00.000Z"]);
    // Four steps and one round after each planned event.
    expect(rounds).toBe(6);
    expect(() => w!.at("2026-12-04T15:00:00.000Z", "too late", () => undefined)).toThrow(/before the simulated time/);
  });
});
