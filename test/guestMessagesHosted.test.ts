import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { propertyFolder } from "../src/cleaner-core/hosted/properties";
import { GUEST_MESSAGES_FILE, readGuestFacts, readGuestMessages } from "../src/guest-messages/store";
import { sampleMessage } from "./airbnbEmails";
import { closeHostedApps } from "./cleanerOauthHarness";
import { hub, supply } from "./hoursFixture";
import { switchOn } from "./featureEnv";
import type { Feature } from "../src/features/features";
import { multiTenantApp, type MultiTenantApp } from "./multiTenantHarness";

/** #242 on the shared service: guest messages, behind the account's "guest-messages" switch, for the property a call names or matches. */

const LANE = "+15555550152";
const PATH = "/mcp";
const SLOW = { timeout: 90_000 };
const NOW = new Date("2026-10-14T15:00:00.000Z");
const TOOLS = ["get_guest_facts", "save_guest_facts", "read_guest_message", "save_guest_reply"];
const LISTING = "Harbor Cottage by the Water";

let open: MultiTenantApp | undefined;
afterEach(() => {
  open?.close();
  open = undefined;
  closeHostedApps();
});

async function account(features: Feature[], listings: string[][] = [[]]) {
  open = await multiTenantApp({ env: { SUPPLY_CORE: "1" }, now: () => NOW });
  const m = open;
  const { tenant } = m.registry.create({ label: "Lane", twilioNumber: LANE });
  switchOn(m.registry, tenant.id, ...features);
  const properties = listings.map((titles, index) => {
    const property = m.registry.addProperty(tenant.id, `${12 + index} Scratch Lane`);
    m.registry.setFlow(tenant.id, property.id, "supplies", true);
    const root = propertyFolder(m.app.root, tenant.id, property);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "hub.json"), JSON.stringify({ ...hub, property: { ...hub.property, nickname: `Scratch ${index}` }, ...(titles.length ? { airbnbListings: titles } : {}) }));
    writeFileSync(join(root, "supply.json"), JSON.stringify(supply));
    return { property, root };
  });
  const token = await m.joinAt(tenant.id, "grok", PATH);
  return { m, token, properties };
}

describe("guest messages on the shared service", () => {
  it("isn't listed or answered without the account's guest-messages switch", SLOW, async () => {
    const { m, token, properties } = await account([]);
    const names = await m.toolNames(PATH, token);
    expect(names.filter((name) => TOOLS.includes(name))).toEqual([]);
    expect((await m.toolAt(PATH, token, "get_guest_facts", { property: properties[0]!.property.id })).isError).toBe(true);
  });

  it("is listed with the account's guest-messages switch on and saves a fact and reads a message for the property named", SLOW, async () => {
    const { m, token, properties } = await account(["guest-messages"]);
    const [{ property, root }] = properties as [(typeof properties)[number]];
    const names = await m.toolNames(PATH, token);
    expect(names.filter((name) => TOOLS.includes(name)).sort()).toEqual([...TOOLS].sort());
    expect((await m.toolAt(PATH, token, "save_guest_facts", { property: property.id, topic: "parking", text: "Driveway, left side." })).isError).toBe(false);
    const read = await m.toolAt(PATH, token, "read_guest_message", { property: property.id, email: sampleMessage("message") });
    expect(read.isError).toBe(false);
    expect(read.structured).toMatchObject({ guest: "Jamie", facts: [{ topic: "parking", text: "Driveway, left side." }] });
    expect(readGuestFacts(root).facts).toHaveLength(1);
    expect(readGuestMessages(root).map((record) => record.event)).toEqual(["taken"]);
  });

  it("routes a message to the one property whose listing matches", SLOW, async () => {
    const { m, token, properties } = await account(["guest-messages"], [["Lakeside Loft"], [LISTING]]);
    const read = await m.toolAt(PATH, token, "read_guest_message", { email: sampleMessage("message") });
    expect(read.isError).toBe(false);
    expect(existsSync(join(properties[0]!.root, GUEST_MESSAGES_FILE))).toBe(false);
    expect(readGuestMessages(properties[1]!.root)).toHaveLength(1);
  });

  it("names the routed property, so the reply can go to it", SLOW, async () => {
    const { m, token, properties } = await account(["guest-messages"], [["Lakeside Loft"], [LISTING]]);
    const read = await m.toolAt(PATH, token, "read_guest_message", { email: sampleMessage("message") });
    const target = properties[1]!.property;
    expect(read.structured).toMatchObject({ property: { id: target.id, label: target.label } });
    expect(String(read.structured?.next)).toContain(target.id);
    const reply = await m.toolAt(PATH, token, "save_guest_reply", { property: (read.structured!.property as { id: string }).id, messageId: read.structured!.messageId, text: "Park in the driveway, left side." });
    expect(reply.isError).toBe(false);
    expect(reply.structured?.confirmation).toBeDefined();
  });

  it("asks which property when none match, and when both match, storing nothing", SLOW, async () => {
    for (const listings of [[["Lakeside Loft"], ["Pine Cabin"]], [[LISTING], [LISTING]]]) {
      const { m, token, properties } = await account(["guest-messages"], listings);
      const asked = await m.toolAt(PATH, token, "read_guest_message", { email: sampleMessage("message") });
      expect(asked.isError).toBe(true);
      expect(asked.text).toContain("Which property");
      for (const { root } of properties) expect(existsSync(join(root, GUEST_MESSAGES_FILE))).toBe(false);
      open?.close();
      open = undefined;
      closeHostedApps();
    }
  });

  it("lists guest_auto_replies only with the auto-send switch on, which needs guest messages too", SLOW, async () => {
    for (const [features, listed] of [[["guest-messages"], false], [["guest-auto-replies"], false], [["guest-messages", "guest-auto-replies"], true]] as [Feature[], boolean][]) {
      const { m, token, properties } = await account(features);
      const property = properties[0]!.property;
      expect((await m.toolNames(PATH, token)).includes("guest_auto_replies")).toBe(listed);
      const status = await m.toolAt(PATH, token, "guest_auto_replies", { property: property.id });
      expect(status.isError).toBe(!listed);
      if (listed) expect(status.structured).toMatchObject({ on: false, topics: [] });
      const init = JSON.stringify(await m.rpcAt(PATH, token, "initialize", { protocolVersion: "2025-06-18" }));
      expect(init.includes("guest_auto_replies turns that on")).toBe(listed);
      open?.close();
      open = undefined;
      closeHostedApps();
    }
  });

  it("sends a wifi answer on its own once the host turns it on, and keeps a question on a topic that isn't on for the host", SLOW, async () => {
    const { m, token, properties } = await account(["guest-messages", "guest-auto-replies"]);
    const [{ property, root }] = properties as [(typeof properties)[number]];
    const at = (name: string, args: Record<string, unknown>) => m.toolAt(PATH, token, name, { property: property.id, ...args });
    expect((await at("save_guest_facts", { topic: "wifi", text: "Network HarborGuest, password sunny2024." })).isError).toBe(false);
    expect((await at("save_guest_facts", { topic: "parking", text: "Driveway, left side." })).isError).toBe(false);
    const asked = await at("guest_auto_replies", { on: true, topics: ["wifi"] });
    const code = (asked.structured!.confirmation as { code: string }).code;
    expect((await at("guest_auto_replies", { on: true, topics: ["wifi"], confirmation: code })).structured).toMatchObject({ on: true, topics: ["wifi"] });
    // On the fixture hub's Oct 20 to 25 stay.
    const fixture = sampleMessage("wifi-parking");
    const wifi = { ...fixture, subject: fixture.subject.replace("Oct 18 - 22", "Oct 20 - 25"), body: fixture.body.replace("HMXK4Q2Z9R", "HMSCRATCH1") };
    const one = await at("read_guest_message", { email: { ...wifi, messageId: "<wifi-only@example.test>", body: wifi.body.replace("What's the wifi password, and where do we park?", "What's the wifi password?") } });
    expect(one.structured?.autoSend, JSON.stringify(one.structured)).toEqual({ ok: true, topics: ["wifi"] });
    const sentOut = await at("save_guest_reply", { messageId: one.structured!.messageId, text: "The wifi is HarborGuest, password sunny2024.", auto: true, certain: true });
    expect(sentOut.isError).toBe(false);
    expect(sentOut.structured).toMatchObject({ autoApproved: true, topics: ["wifi"] });
    const both = await at("read_guest_message", { email: wifi });
    expect(both.structured?.autoSend).toEqual({ ok: false, why: "it's about parking, which the host hasn't let go out on its own" });
    expect(readGuestMessages(root).map((record) => record.event)).toEqual(["taken", "reply-auto", "taken"]);
  });

  it("initialize carries the guest line only with the account's switch on", SLOW, async () => {
    const off = await account([]);
    const before = await off.m.rpcAt(PATH, off.token, "initialize", { protocolVersion: "2025-06-18" });
    expect(JSON.stringify(before)).not.toContain("read_guest_message");
    open?.close();
    closeHostedApps();
    const on = await account(["guest-messages"]);
    const after = await on.m.rpcAt(PATH, on.token, "initialize", { protocolVersion: "2025-06-18" });
    expect(JSON.stringify(after)).toContain("read_guest_message");
  });
});
