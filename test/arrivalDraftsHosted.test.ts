import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { propertyFolder, type Property } from "../src/cleaner-core/hosted/properties";
import type { Tenant } from "../src/cleaner-core/hosted/registry";
import { resetFixerDesks } from "../src/fixer-core/desk";
import { readFixer } from "../src/fixer-core/store";
import { readGuestMessages } from "../src/guest-messages/store";
import { HOST_ALERTS_FILE, readHostAlerts } from "../src/host-alerts/ledger";
import { resetHostAlertClock, tickAllHostAlerts } from "../src/hosted/hostAlerts";
import { zonedInstant } from "../src/hub/calendar";
import type { Feature } from "../src/features/features";
import { closeHostedApps } from "./cleanerOauthHarness";
import { switchOn } from "./featureEnv";
import { multiTenantApp, type MultiTenantApp } from "./multiTenantHarness";

/**
 * #242's arrival messages on the shared service: behind the account's "arrival-drafts" switch, a note through the
 * host-alert clock when a stay's draft is due, and the host's approval. 555 numbers, a made-up stay, a stubbed
 * routine; nothing reaches a guest or a phone.
 */

const LANE = "+15555550172";
const JOE = "+15555550173";
const PATH = "/mcp";
const SLOW = { timeout: 90_000 };
const NY = "America/New_York";
const PLACE = { address: "12 Scratch Lane, Teaneck, NJ 07666", timeZone: NY };
const JOES = { name: "Joe's Plumbing", trades: ["plumbing"], reach: { phone: JOE }, preferredFor: [{ trade: "plumbing", rank: 1 }] };
const HOOK = { url: "https://example.com/alerts-hook", token: "made-up-key-242" };
const TOOLS = ["get_arrival_drafts", "save_arrival_message"];
const KEY = "cal:2026-12-12:2026-12-14";

let open: MultiTenantApp | undefined;
const clock = { now: new Date(zonedInstant("2026-12-10", "09:00", NY)) };
afterEach(() => {
  open?.close();
  open = undefined;
  closeHostedApps();
  resetFixerDesks();
  resetHostAlertClock();
  clock.now = new Date(zonedInstant("2026-12-10", "09:00", NY));
});

async function account(features: Feature[]) {
  open = await multiTenantApp({ env: { SUPPLY_CORE: "1" }, now: () => clock.now });
  const m = open;
  const { tenant } = m.registry.create({ label: "Lane", twilioNumber: LANE });
  switchOn(m.registry, tenant.id, ...features);
  const property = m.registry.addProperty(tenant.id, "12 Scratch Lane");
  const root = propertyFolder(m.app.root, tenant.id, property);
  mkdirSync(root, { recursive: true });
  const token = await m.joinAt(tenant.id, "grok", PATH);
  return { m, tenant, property, token, root };
}

/** Fixer Core on and active with its Alerts routine connected, so the clock has a host-note path; then the stay. */
async function activeFixer(m: MultiTenantApp, token: string, property: Property, root: string) {
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await m.toolAt(PATH, token, name, { property: property.id, ...args });
    expect(reply.isError, `${name}: ${reply.text}`).toBe(false);
    return reply;
  };
  await call("set_flows", { fixer: true });
  await call("save_fixer_property", PLACE);
  await call("save_fixer_sources", { done: true });
  await call("save_pro", JOES);
  await call("save_fixer_settings", { prosDone: true });
  await call("save_fixer_settings", { upkeepDone: true });
  await call("activate_fixer");
  const link = await call("save_repair_alerts");
  const posted = await m.app.http(new URL(String(link.structured!.uploadUrl)).pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(HOOK) });
  expect(posted.status).toBe(200);
  writeFileSync(
    join(root, "hub.json"),
    JSON.stringify({ schemaVersion: 1, property: { nickname: "Scratch Lane", address: PLACE.address, timeZone: NY, checkInTime: "16:00", checkoutTime: "11:00" }, calendars: [], stays: [{ checkIn: "2026-12-12", checkout: "2026-12-14", kind: "stay" }] }),
  );
  return call;
}

const news = (m: MultiTenantApp, tenant: Tenant, property: Property) => readFixer(propertyFolder(m.app.root, tenant.id, property)).news ?? [];

describe("arrival messages on the shared service", () => {
  it("aren't listed, answered or told without the account's arrival-drafts switch", SLOW, async () => {
    const { m, token, property, root } = await account(["guest-messages"]);
    await activeFixer(m, token, property, root);
    const names = await m.toolNames(PATH, token);
    expect(names.filter((name) => TOOLS.includes(name))).toEqual([]);
    expect(names).toContain("get_guest_facts");
    expect((await m.toolAt(PATH, token, "get_arrival_drafts", { property: property.id })).isError).toBe(true);
    clock.now = new Date(zonedInstant("2026-12-10", "16:05", NY));
    await tickAllHostAlerts(m.hosted());
    expect(existsSync(join(root, HOST_ALERTS_FILE))).toBe(false);
    expect(readGuestMessages(root)).toEqual([]);
  });

  it("with the switch on: the note goes once, on time, the draft is the host's words, and the host's yes is recorded", SLOW, async () => {
    const { m, tenant, token, property, root } = await account(["arrival-drafts"]);
    const call = await activeFixer(m, token, property, root);
    const names = await m.toolNames(PATH, token);
    expect(names.filter((name) => TOOLS.includes(name)).sort()).toEqual([...TOOLS].sort());
    // The guest-message tools stay behind their own switch.
    expect(names).not.toContain("read_guest_message");
    const textsBefore = m.sms.sent.length;

    // Not due before 4 PM two days ahead.
    clock.now = new Date(zonedInstant("2026-12-10", "15:55", NY));
    await tickAllHostAlerts(m.hosted());
    expect(news(m, tenant, property).filter((n) => n.noteId?.startsWith("arrival:"))).toEqual([]);

    clock.now = new Date(zonedInstant("2026-12-10", "16:00", NY));
    resetHostAlertClock();
    await tickAllHostAlerts(m.hosted());
    resetHostAlertClock();
    await tickAllHostAlerts(m.hosted());
    const told = news(m, tenant, property).filter((n) => n.noteId?.startsWith("arrival:"));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toBe("The arrival message for the stay from Saturday, Dec 12 to Monday, Dec 14 is ready. They check in Saturday, Dec 12 at 4:00 PM. Call get_arrival_drafts, show the host this stay's draft, and ask whether it's good to send.");
    expect(readHostAlerts(root).alerts.filter((a) => a.kind === "arrival").map((a) => a.via)).toEqual(["fixer"]);

    const drafts = await call("get_arrival_drafts");
    const stay = (drafts.structured!.stays as Record<string, unknown>[])[0]!;
    expect(stay).toMatchObject({ stay: KEY, status: "ready", code: "host" });
    expect(String(stay.draft)).toContain("Check-in is from 4:00 PM on Saturday, Dec 12, and checkout is by 11:00 AM on Monday, Dec 14.");
    const preview = await call("save_arrival_message", { stay: KEY, text: stay.draft });
    const code = (preview.structured!.confirmation as { code: string }).code;
    expect((await call("save_arrival_message", { stay: KEY, text: stay.draft, confirmation: code })).structured).toMatchObject({ approved: true });
    expect(((await call("get_arrival_drafts")).structured!.stays as Record<string, unknown>[])[0]!.status).toBe("approved");
    // Nothing went to a guest or a phone.
    expect(m.sms.sent.length).toBe(textsBefore);
  });
});
