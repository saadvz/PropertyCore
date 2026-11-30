import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { propertyFolder } from "../src/cleaner-core/hosted/properties";
import { readPackages } from "../src/package-arrivals/store";
import { closeHostedApps } from "./cleanerOauthHarness";
import { hub } from "./hoursFixture";
import { switchOn } from "./featureEnv";
import type { Feature } from "../src/features/features";
import { multiTenantApp, type MultiTenantApp } from "./multiTenantHarness";
import { order, writeOrders } from "./packageFixture";

/** #241 on the shared service: read_carrier_email, behind the account's Carrier emails switch with Package arrivals on. */

const LANE = "+15555550152";
const PATH = "/mcp";
const SLOW = { timeout: 90_000 };
const NOW = new Date("2026-11-18T18:00:00.000Z");

let open: MultiTenantApp | undefined;
afterEach(() => {
  open?.close();
  open = undefined;
  closeHostedApps();
});

function fixture(name: string) {
  const raw = readFileSync(join("test/fixtures/carrier-emails", `${name}.txt`), "utf8");
  const [head, ...rest] = raw.split("\n\n");
  const header = (key: string) => (head ?? "").split("\n").find((line) => line.startsWith(`${key}: `))?.slice(key.length + 2) ?? "";
  return { from: header("From"), subject: header("Subject"), body: rest.join("\n\n"), messageId: `<${name}@example.test>`, receivedAt: "2026-11-18T16:40:00.000Z" };
}

async function account(features: Feature[]) {
  open = await multiTenantApp({ env: { SUPPLY_CORE: "1" }, now: () => NOW });
  const m = open;
  const { tenant } = m.registry.create({ label: "Lane", twilioNumber: LANE });
  switchOn(m.registry, tenant.id, ...features);
  const lane = m.registry.addProperty(tenant.id, "12 Scratch Lane");
  const hill = m.registry.addProperty(tenant.id, "3 Sample Hill");
  const roots: string[] = [];
  for (const [property, address] of [[lane, "12 Scratch Lane, Teaneck, NJ 07666"], [hill, "3 Sample Hill, Montclair, NJ 07042"]] as const) {
    m.registry.setFlow(tenant.id, property.id, "supplies", true);
    const root = propertyFolder(m.app.root, tenant.id, property);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "hub.json"), JSON.stringify({ ...hub, property: { ...hub.property, address } }));
    writeOrders(root, [order("ord_a", { expectedBy: "2026-11-25" })]);
    roots.push(root);
  }
  const token = await m.joinAt(tenant.id, "grok", PATH);
  return { m, token, lane, hill, roots };
}

describe("read_carrier_email on the shared service", () => {
  it("isn't listed or answered with Package arrivals alone", SLOW, async () => {
    const { m, token, lane } = await account(["packages"]);
    expect(await m.toolNames(PATH, token)).not.toContain("read_carrier_email");
    expect((await m.toolAt(PATH, token, "read_carrier_email", { property: lane.id, email: fixture("usps-delivered") })).isError).toBe(true);
  });

  it("isn't on with Carrier emails alone: it needs Package arrivals", SLOW, async () => {
    const { m, token } = await account(["carrier-emails"]);
    expect(await m.toolNames(PATH, token)).not.toContain("read_carrier_email");
  });

  it("with both on, goes to the property whose ZIP the email shows, and asks when none matches", SLOW, async () => {
    const { m, token, roots } = await account(["packages", "carrier-emails"]);
    expect(await m.toolNames(PATH, token)).toContain("read_carrier_email");
    const reply = await m.toolAt(PATH, token, "read_carrier_email", { email: fixture("usps-delivered") });
    expect(reply.isError).toBe(false);
    expect(reply.structured).toMatchObject({ outcome: "recorded", orderId: "usps:9400100000000000000011" });
    expect(readPackages(roots[0]!).notices?.["usps:9400100000000000000011"]).toBeDefined();
    expect(readPackages(roots[1]!).notices).toBeUndefined();
    const unsure = await m.toolAt(PATH, token, "read_carrier_email", { email: fixture("ups-scheduled") });
    expect(unsure.isError).toBe(true);
    expect(unsure.text).toContain("Which property is this carrier email for?");
  });
});
