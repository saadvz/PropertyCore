import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { propertyContext } from "../src/cleaner-core/hosted/router";
import { resetFixerDesks } from "../src/fixer-core/desk";
import { lockCall, resetLockDesks } from "../src/hosted/locks";
import { listedManagerFront, managerCall } from "../src/hosted/manager";
import { hubFor, resetHubs } from "../src/hub/hub";
import { DOOR_GRANTS_FILE } from "../src/hub/grants";
import { FakeLockAdapter } from "../src/locks/fake";
import { setLockAdapter } from "../src/locks/registry";
import { emptyLocks, readDoorLocks, storedDevice, writeDoorLocks } from "../src/locks/settings";
import { crewOf } from "../src/manager/crew";
import { readManager } from "../src/manager/store";
import { readOversight } from "../src/oversight/store";
import { visitLogFor } from "../src/visits/store";
import type { Feature } from "../src/features/features";
import { closeHostedApps } from "./cleanerOauthHarness";
import { FAKE_LOCK_CREDENTIALS, switchOn } from "./featureEnv";
import { multiTenantApp, type MultiTenantApp } from "./multiTenantHarness";

/**
 * The house manager on the shared service (#240): its tools only behind the account's switch, manager and crew codes
 * only with it, the host's standard and an urgent visit each after the host's yes. Fake lock adapter, made-up people,
 * 555 numbers, no code in any reply.
 */

const NOW = new Date("2027-01-12T12:00:00.000Z"); // 7 AM in New York
const PAT = "+15555550120";
let open: MultiTenantApp | undefined;

afterEach(() => {
  open?.close();
  open = undefined;
  closeHostedApps();
  resetFixerDesks();
  resetHubs();
  setLockAdapter(undefined);
  resetLockDesks();
});

async function world(features: Feature[] = ["locks", "oversight", "manager"]) {
  open = await multiTenantApp({ env: { ...FAKE_LOCK_CREDENTIALS }, now: () => NOW });
  const m = open;
  const fake = new FakeLockAdapter();
  setLockAdapter(fake);
  const { tenant } = m.registry.create({ label: "Lane", twilioNumber: "+15555550150" });
  switchOn(m.registry, tenant.id, ...features);
  m.registry.addProperty(tenant.id, "Lane house");
  m.registry.setFlow(tenant.id, m.registry.get(tenant.id)!.properties[0]!.id, "fixer", true);
  const fresh = m.registry.get(tenant.id)!;
  const property = fresh.properties[0]!;
  const ctx = propertyContext(m.hosted(), fresh, property);
  const door = fake.addDevice(tenant.id, { id: "dev-front", name: "Front door" });
  const hub = hubFor(ctx.root, { now: () => NOW });
  hub.saveProperty({ address: "12 Scratch Lane, Teaneck, NJ 07666", timeZone: "America/New_York" });
  hub.doorAccess(ctx.env).saveLocks({ ...emptyLocks(), customerKey: tenant.id, devices: [storedDevice(door)], doors: [door.id], activeAt: NOW.toISOString() });
  return { m, fake, tenant: fresh, property, root: ctx.root };
}

const names = (tools: Record<string, unknown>[]) => tools.map((tool) => tool.name).sort();

describe("the house manager on the shared service (#240)", () => {
  it("lists its tools only with the account's house manager switch on", async () => {
    const on = await world();
    expect(names(listedManagerFront(on.m.hosted(), on.tenant))).toEqual(["list_urgent_visits", "turnover_checks", "turnover_standard", "urgent_visit"]);
    open?.close();
    const off = await world(["locks", "oversight"]);
    expect(listedManagerFront(off.m.hosted(), off.tenant)).toEqual([]);
    expect((await managerCall(off.m.hosted(), off.tenant, off.property, "turnover_checks", {})).isError).toBe(true);
  });

  it("takes a manager or crew role for a standing code only with the switch on", async () => {
    const on = await world();
    const asked = await lockCall(on.m.hosted(), on.tenant, on.property, "add_standing_code", { name: "Lee Park", phone: "+15555550112", role: "crew" });
    expect(asked.isError).toBe(false);
    expect(asked.text).toContain("as part of the manager's crew");
    open?.close();
    const off = await world(["locks", "oversight"]);
    const refused = await lockCall(off.m.hosted(), off.tenant, off.property, "add_standing_code", { name: "Lee Park", phone: "+15555550112", role: "crew" });
    expect(refused).toMatchObject({ isError: true, text: "Say who they are: owner (the host), co-owner, or co-host." });
  });

  it("saves the host's turnover standard only after their yes, and reads the made-up one until then", async () => {
    const { m, tenant, property, root } = await world();
    const call = (args: Record<string, unknown>) => managerCall(m.hosted(), tenant, property, "turnover_standard", args);
    expect((await call({})).structured).toMatchObject({ madeUp: true, standard: { name: "Made-up standard (test)" } });
    const standard = { name: "Lane agreement 2027", minPhotos: 5 };
    const asked = await call({ standard });
    expect(asked.structured).toMatchObject({ saved: false });
    expect(readManager(root).standard).toBeUndefined();
    const saved = await call({ standard, confirmation: (asked.structured!.confirmation as { code: string }).code });
    expect(saved.structured).toMatchObject({ saved: true, standard: { name: "Lane agreement 2027", minPhotos: 5, minMinutesOnSite: 90 } });
    expect((await call({})).structured).toMatchObject({ madeUp: false, standard: { name: "Lane agreement 2027" } });
  });

  it("sends someone local in after the host's yes: their own code from now for 2 hours, as a visit the host arranged", async () => {
    const { m, fake, tenant, property, root } = await world();
    const args = { who: "Pat Kim", phone: PAT, reason: "Hall thermostat too cold" };
    const asked = await managerCall(m.hosted(), tenant, property, "urgent_visit", args);
    expect(asked.structured).toMatchObject({ saved: false, visit: { who: "Pat Kim", from: "07:00", to: "09:00", note: "Urgent: Hall thermostat too cold" } });
    expect(readOversight(root).visits).toEqual([]);
    expect(fake.liveCodes("dev-front")).toEqual([]);
    const saved = await managerCall(m.hosted(), tenant, property, "urgent_visit", { ...args, confirmation: (asked.structured!.confirmation as { code: string }).code });
    expect(saved.structured).toMatchObject({ saved: true, urgent: true });
    const [visit] = readOversight(root).visits;
    expect(visit).toMatchObject({ who: "Pat Kim", date: "2027-01-12", from: "07:00", to: "09:00", phone: PAT, confirmed: { by: "host", via: "host-arranged" } });
    expect(readManager(root).urgent).toEqual([{ visitId: visit!.id, savedAt: NOW.toISOString(), reason: "Hall thermostat too cold" }]);
    // On the lock now, not on the next round: someone is on their way.
    expect(fake.liveCodes("dev-front")).toHaveLength(1);
    expect(JSON.stringify([asked, saved])).not.toContain(fake.liveCodes("dev-front")[0]!.code);
    // The visit's code keeps its visit id, so its entry stays the urgent visit's after the grant is pruned.
    expect(Object.values(visitLogFor(root).codeNames())).toContainEqual({ role: "visitor", visitId: visit!.id });
  });

  it("refuses an urgent visit without expected visits on for the account", async () => {
    const { m, tenant, property } = await world(["locks", "manager"]);
    expect(await managerCall(m.hosted(), tenant, property, "urgent_visit", { who: "Pat Kim", phone: PAT })).toMatchObject({ isError: true, text: "Urgent visits need expected visits and connected locks on for this account." });
  });
});

describe("whose an entry was, after the code is gone (#240)", () => {
  it("names a crew member's old code from the visit log's code names once its grant is pruned", async () => {
    const { root } = await world();
    const file = readDoorLocks(root);
    writeDoorLocks(root, { ...file, standing: [{ id: "std_lee", name: "Lee Park", phone: "+15555550112", role: "crew", addedAt: NOW.toISOString() }] });
    visitLogFor(root).nameCode("Standing abcdefgh", { role: "shared", standingId: "std_lee" });
    if (existsSync(join(root, DOOR_GRANTS_FILE))) rmSync(join(root, DOOR_GRANTS_FILE));
    expect(crewOf(root)).toEqual([{ id: "std_lee", name: "Lee Park", role: "crew", codes: ["standing abcdefgh"] }]);
    // The id is kept as saved, and a standing code without one still reads as shared.
    visitLogFor(root).nameCode("Standing hgfedcba", { role: "shared" });
    expect(visitLogFor(root).codeNames()).toEqual({ "Standing abcdefgh": { role: "shared", standingId: "std_lee" }, "Standing hgfedcba": { role: "shared" } });
  });
});
