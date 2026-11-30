import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { propertyContext } from "../src/cleaner-core/hosted/router";
import { resetFixerDesks } from "../src/fixer-core/desk";
import { readFixer } from "../src/fixer-core/store";
import { resetLockDesks } from "../src/hosted/locks";
import { hubFor, resetHubs } from "../src/hub/hub";
import type { LockWebhookEvent } from "../src/locks/adapter";
import { FakeLockAdapter } from "../src/locks/fake";
import { setLockAdapter } from "../src/locks/registry";
import { SeamLockAdapter } from "../src/locks/seam";
import { emptyLocks, storedDevice } from "../src/locks/settings";
import { visitLogFor } from "../src/visits/store";
import { closeHostedApps } from "./cleanerOauthHarness";
import { FAKE_LOCK_CREDENTIALS, switchOn } from "./featureEnv";
import { multiTenantApp, type MultiTenantApp } from "./multiTenantHarness";

/**
 * Empty-house sensor alerts (#240): a thermostat or noise sensor connected through the lock partner (#180) goes past
 * its limit, the line is kept, and the host hears it once, with the quick way to send someone local in when nobody is
 * staying. Behind the account's house manager switch. Fake adapter, made-up ids, 555 numbers.
 */

const NOW = new Date("2027-01-12T09:00:00.000Z");
let clock = new Date(NOW);
let open: MultiTenantApp | undefined;

afterEach(() => {
  open?.close();
  open = undefined;
  closeHostedApps();
  resetFixerDesks();
  resetHubs();
  setLockAdapter(undefined);
  resetLockDesks();
  clock = new Date(NOW);
});

async function world(options: { manager?: boolean } = {}) {
  open = await multiTenantApp({ env: { ...FAKE_LOCK_CREDENTIALS }, now: () => clock });
  const m = open;
  const fake = new FakeLockAdapter();
  setLockAdapter(fake);
  const { tenant } = m.registry.create({ label: "Lane", twilioNumber: "+15555550150" });
  switchOn(m.registry, tenant.id, "locks");
  if (options.manager !== false) switchOn(m.registry, tenant.id, "manager");
  m.registry.addProperty(tenant.id, "Lane house");
  const fresh = m.registry.get(tenant.id)!;
  m.registry.setFlow(tenant.id, fresh.properties[0]!.id, "fixer", true);
  const prop = m.registry.get(tenant.id)!.properties[0]!;
  const ctx = propertyContext(m.hosted(), m.registry.get(tenant.id)!, prop);
  const door = fake.addDevice(tenant.id, { id: "dev-front", name: "Front door" });
  const thermostat = fake.addDevice(tenant.id, { id: "dev-thermo", name: "Hall thermostat", kind: "thermostat" });
  const hub = hubFor(ctx.root, { now: () => clock });
  hub.saveProperty({ address: "12 Scratch Lane, Teaneck, NJ 07666", timeZone: "America/New_York" });
  hub.doorAccess(ctx.env).saveLocks({ ...emptyLocks(), customerKey: tenant.id, devices: [storedDevice(door), storedDevice(thermostat)], doors: [door.id], activeAt: NOW.toISOString() });
  const send = (event: LockWebhookEvent) => {
    const signed = fake.webhook(event);
    return m.app.http("/webhooks/seam", { method: "POST", headers: { "content-type": "application/json", ...signed.headers }, body: signed.body });
  };
  const news = () => [...(readFixer(ctx.root).news ?? []), ...readFixer(ctx.root).jobs.flatMap((job) => job.news)].filter((item) => item.kind === "lock").map((item) => item.text);
  const stays = (list: { checkIn: string; checkout: string }[]) => {
    const path = join(ctx.root, "hub.json");
    const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...file, stays: list.map((stay) => ({ ...stay, kind: "stay" })) }));
    resetHubs();
  };
  return { root: ctx.root, send, news, stays };
}

const cold = (id: string, at = NOW.toISOString()): LockWebhookEvent => ({ id, kind: "sensor-alert", partnerType: "thermostat.temperature_threshold_exceeded", at, deviceId: "dev-thermo", sensor: { reading: "too-cold", celsius: 3.5, limitCelsius: 4 } });
const back = (id: string, at: string): LockWebhookEvent => ({ id, kind: "sensor-clear", partnerType: "thermostat.temperature_threshold_no_longer_exceeded", at, deviceId: "dev-thermo", sensor: { reading: "clear", celsius: 7 } });

describe("empty-house sensor alerts (#240)", () => {
  it("keeps the line and tells the host once, offering someone local a code when nobody is staying", async () => {
    const { root, send, news } = await world();
    expect((await send(cold("evt-cold-1"))).status).toBe(200);
    const lines = visitLogFor(root).read().filter((line) => line.type === "sensor");
    expect(lines).toEqual([expect.objectContaining({ id: "evt-cold-1", device: "Hall thermostat", reading: "too-cold", celsius: 3.5, limitCelsius: 4 })]);
    expect(news()).toEqual(["The Hall thermostat reads 3.5°C (38°F), under its 4°C (39°F) limit, and nobody is staying at the house. Want to send someone local in? Tell me who and their mobile: they get their own door code for the next 2 hours, and the visit is logged."]);
    // The same episode, an hour later: nothing new for the host.
    clock = new Date(NOW.getTime() + 3600_000);
    await send(cold("evt-cold-2", clock.toISOString()));
    expect(news()).toHaveLength(1);
    // Back inside its limit.
    await send(back("evt-warm", new Date(NOW.getTime() + 2 * 3600_000).toISOString()));
    expect(news().at(-1)).toBe("The Hall thermostat is back inside its limit, at 7°C (45°F).");
  });

  it("says guests are staying when they are, and doesn't offer a code", async () => {
    const { send, news, stays } = await world();
    stays([{ checkIn: "2027-01-10", checkout: "2027-01-14" }]);
    await send(cold("evt-cold-stay"));
    expect(news()).toEqual(["The Hall thermostat reads 3.5°C (38°F), under its 4°C (39°F) limit. Guests are staying now, so check with them first."]);
  });

  it("with the house manager switch off, keeps the line and tells nobody", async () => {
    const { root, send, news } = await world({ manager: false });
    await send(cold("evt-cold-off"));
    expect(visitLogFor(root).read().some((line) => line.id === "evt-cold-off")).toBe(true);
    expect(news()).toEqual([]);
  });

  it("reads the lock partner's own thermostat and noise events (#240)", () => {
    const secret = `whsec_${randomBytes(24).toString("base64")}`;
    const adapter = new SeamLockAdapter({ apiKey: "seam_test_not_real", webhookSecret: secret, now: () => NOW });
    const sign = (body: string, id: string) => {
      const timestamp = String(Math.floor(NOW.getTime() / 1000));
      const signature = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64");
      return { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` };
    };
    // The partner's documented thermostat threshold event, with made-up ids.
    const body = JSON.stringify({ event_id: "evt_thermo_1", device_id: "dev-thermo", event_type: "thermostat.temperature_threshold_exceeded", occurred_at: "2027-01-12T08:58:02.212Z", created_at: "2027-01-12T08:58:05.894Z", temperature_celsius: 3.5, temperature_fahrenheit: 38.3, lower_limit_celsius: 4, lower_limit_fahrenheit: 39.2, upper_limit_celsius: 30, upper_limit_fahrenheit: 86, connected_account_id: "acct_x" });
    expect(adapter.parseWebhook({ headers: sign(body, "msg_t1"), body })).toMatchObject({ id: "evt_thermo_1", kind: "sensor-alert", deviceId: "dev-thermo", sensor: { reading: "too-cold", celsius: 3.5, limitCelsius: 4 } });
    const warm = JSON.stringify({ event_id: "evt_thermo_2", device_id: "dev-thermo", event_type: "thermostat.temperature_threshold_exceeded", occurred_at: "2027-07-12T18:00:00.000Z", temperature_celsius: 31.5, lower_limit_celsius: 4, upper_limit_celsius: 30 });
    expect(adapter.parseWebhook({ headers: sign(warm, "msg_t2"), body: warm })?.sensor).toEqual({ reading: "too-warm", celsius: 31.5, limitCelsius: 30 });
    const clear = JSON.stringify({ event_id: "evt_thermo_3", device_id: "dev-thermo", event_type: "thermostat.temperature_threshold_no_longer_exceeded", occurred_at: "2027-01-12T10:00:00.000Z", temperature_celsius: 7 });
    expect(adapter.parseWebhook({ headers: sign(clear, "msg_t3"), body: clear })).toMatchObject({ kind: "sensor-clear", sensor: { reading: "clear", celsius: 7 } });
    const noise = JSON.stringify({ event_id: "evt_noise_1", device_id: "dev-noise", event_type: "noise_sensor.noise_threshold_triggered", occurred_at: "2027-01-12T03:00:00.000Z" });
    expect(adapter.parseWebhook({ headers: sign(noise, "msg_n1"), body: noise })).toMatchObject({ kind: "sensor-alert", sensor: { reading: "noise" } });
  });
});
