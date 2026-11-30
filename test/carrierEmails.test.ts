import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { factsFrom, readRecords } from "../src/hours-log/sources";
import { addressMatch, dateIn, readCarrierEmail, timeIn, type CarrierEmailInput } from "../src/package-arrivals/carrierEmail";
import { packageDeskFor, resetPackageDesks } from "../src/package-arrivals/desk";
import { readPackages, supplyKey } from "../src/package-arrivals/store";
import { peopleFor, resetPeople } from "../src/hub/people";
import { cleanupFolders, order, propertyFolder, PROPERTY_ID, writeOrders } from "./packageFixture";

/**
 * #241: carrier notices in the host's email become expected deliveries beside Supply Core's orders. The fixtures are
 * made-up emails in each carrier's real format (test/fixtures/carrier-emails/README.md). Made-up property, 555 numbers.
 */

afterEach(() => {
  resetPackageDesks();
  resetPeople();
  cleanupFolders();
});

const HOST = "+15555550100";
const ANA = "+15555550111";

/** A fixture as the agent passes it: From and Subject headers, then the body. */
function carrierEmail(name: string, receivedAt: string, extra: Partial<CarrierEmailInput> = {}): CarrierEmailInput {
  const raw = readFileSync(join("test/fixtures/carrier-emails", `${name}.txt`), "utf8");
  const [head, ...rest] = raw.split("\n\n");
  const header = (key: string) => (head ?? "").split("\n").find((line) => line.startsWith(`${key}: `))?.slice(key.length + 2) ?? "";
  return { from: header("From"), subject: header("Subject"), body: rest.join("\n\n"), messageId: `<${name}-${receivedAt}@example.test>`, receivedAt, ...extra };
}

/** New York in November is UTC-5. */
const ny = (date: string, time: string) => new Date(`${date}T${time}:00.000-05:00`);

function setup(now = ny("2026-11-17", "10:00"), orders = [order("ord_a", { expectedBy: "2026-11-25" })]) {
  const { root, accountRoot } = propertyFolder();
  writeOrders(root, orders);
  let clock = now;
  const desk = packageDeskFor(root, { now: () => clock });
  return { root, accountRoot, desk, setNow: (next: Date) => (clock = next) };
}

const s = (reply: { structured?: Record<string, unknown>; isError: boolean }) => {
  expect(reply.isError).toBe(false);
  return reply.structured as Record<string, any>;
};

const GMAIL_PASS = (domain: string) => `Authentication-Results: mx.google.com; dkim=pass header.i=@${domain} header.s=s1; spf=pass smtp.mailfrom=bounce@${domain}; dmarc=pass (p=REJECT) header.from=${domain}`;
const GMAIL_FAIL = (domain: string) => `Authentication-Results: mx.google.com; spf=fail smtp.mailfrom=lookalike.test; dmarc=fail (p=REJECT) header.from=${domain}`;

describe("reading each carrier's notice", () => {
  const read = (name: string) => {
    const result = readCarrierEmail(carrierEmail(name, "2026-11-17T15:00:00.000Z"), "2026-11-17");
    if (!result.ok) throw new Error(`${name}: ${result.reason}`);
    return result.notice;
  };

  it("UPS: the tracking number without spaces, the scheduled day, the shipper and the reference", () => {
    expect(read("ups-scheduled")).toMatchObject({ carrier: "ups", tracking: "1Z999AA10123456784", status: "shipped", expected: { date: "2026-11-19" }, shipper: "Example Mart", orderNumbers: ["EM-55120"], shipTo: { city: "teaneck", state: "NJ" } });
    expect(read("ups-delivered")).toMatchObject({ status: "delivered", delivered: { date: "2026-11-19", time: "14:14" }, leftAt: "front door" });
  });

  it("FedEx: the tracking ID, the scheduled delivery with its time, and a missed delivery", () => {
    expect(read("fedex-shipped")).toMatchObject({ carrier: "fedex", tracking: "123456789012", status: "shipped", expected: { date: "2026-11-18", time: "20:00" }, shipper: "Sample Linens Co", shipTo: { zip: "07666" } });
    expect(read("fedex-missed")).toMatchObject({ tracking: "123456789012", status: "attempted" });
  });

  it("USPS: the expected day from the subject's format, and the delivery sentence with its time and ZIP", () => {
    expect(read("usps-expected")).toMatchObject({ carrier: "usps", tracking: "9400100000000000000011", status: "shipped", expected: { date: "2026-11-18", time: "21:00" } });
    expect(read("usps-expected").shipTo).toBeUndefined();
    expect(read("usps-delivered")).toMatchObject({ status: "delivered", delivered: { date: "2026-11-18", time: "11:29" }, leftAt: "front door or porch", shipTo: { city: "teaneck", state: "NJ", zip: "07666" } });
  });

  it("Amazon: keyed by its order number, with 'Arriving Friday' as the next Friday", () => {
    expect(read("amazon-shipped")).toMatchObject({ carrier: "amazon", tracking: "112-0000000-0000001", status: "shipped", expected: { date: "2026-11-20" }, shipper: "Amazon", shipTo: { street: "12 scratch lane", city: "teaneck" } });
    expect(read("amazon-delivered")).toMatchObject({ status: "delivered", leftAt: "front door or porch" });
  });

  it("reads dates and times in the carriers' ways", () => {
    expect(dateIn("Thursday, 11/19/2026", "2026-11-17")).toBe("2026-11-19");
    expect(dateIn("Wed 11/18 by 8:00 PM", "2026-11-17")).toBe("2026-11-18");
    expect(dateIn("Arriving tomorrow", "2026-11-17")).toBe("2026-11-18");
    expect(dateIn("Arriving Jan 2", "2026-12-30")).toBe("2027-01-02");
    expect(dateIn("Arriving Monday", "2026-11-17")).toBe("2026-11-23");
    expect(timeIn("at 2:14 PM")).toBe("14:14");
    expect(timeIn("by 9:00pm")).toBe("21:00");
    expect(timeIn("12:05 am")).toBe("00:05");
  });

  it("tells the property's address from another one", () => {
    const at = "12 Scratch Lane, Teaneck, NJ 07666";
    expect(addressMatch({ zip: "07666" }, at)).toBe("match");
    expect(addressMatch({ street: "12 scratch lane", city: "teaneck" }, at)).toBe("match");
    expect(addressMatch({ street: "48 example road", zip: "07601" }, at)).toBe("mismatch");
    expect(addressMatch({ street: "14 scratch lane", zip: "07666" }, at)).toBe("mismatch");
    expect(addressMatch({ city: "hackensack", state: "NJ" }, at)).toBe("mismatch");
    // The host may live in the same town: a town alone is never enough.
    expect(addressMatch({ city: "teaneck", state: "NJ" }, at)).toBe("unknown");
    expect(addressMatch(undefined, at)).toBe("unknown");
  });
});

describe("what changes nothing", () => {
  const unchanged = (root: string) => expect(readPackages(root).notices).toBeUndefined();

  it("a sender whose display name is a carrier's address", () => {
    const { desk, root } = setup();
    expect(s(desk.readCarrierEmail({ email: carrierEmail("spoofed-display-name", "2026-11-17T15:00:00.000Z") }))).toMatchObject({ outcome: "refused", reason: "not-a-carrier" });
    unchanged(root);
  });

  it("the host's forward of a carrier email, and a carrier-looking email that quotes a forward", () => {
    const { desk, root } = setup();
    expect(s(desk.readCarrierEmail({ email: carrierEmail("forwarded", "2026-11-17T15:00:00.000Z") }))).toMatchObject({ outcome: "refused", reason: "not-a-carrier" });
    const relayed = carrierEmail("forwarded", "2026-11-17T15:00:00.000Z", { from: "UPS <mcinfo@ups.com>" });
    expect(s(desk.readCarrierEmail({ email: relayed }))).toMatchObject({ outcome: "refused", reason: "forwarded" });
    unchanged(root);
  });

  it("an email from a carrier's address that fails its sender check", () => {
    const { desk, root } = setup();
    const spoofed = carrierEmail("usps-delivered", "2026-11-18T16:40:00.000Z", { authentication: GMAIL_FAIL("usps.com") });
    expect(s(desk.readCarrierEmail({ email: spoofed }))).toMatchObject({ outcome: "refused", reason: "failed-authentication" });
    unchanged(root);
    expect(s(desk.check()).toBringIn).toEqual([]);
  });

  it("a package going to another address, even when the host says it's this property", () => {
    const { desk, root } = setup();
    const reply = s(desk.readCarrierEmail({ email: carrierEmail("ups-home", "2026-11-17T15:00:00.000Z"), thisProperty: true }));
    expect(reply).toMatchObject({ outcome: "refused", reason: "another-address" });
    expect(reply.next).toContain("12 Scratch Lane");
    unchanged(root);
  });

  it("a package whose email shows only the town, until the host says it's for this property", () => {
    const { desk, root } = setup();
    const email = carrierEmail("ups-scheduled", "2026-11-17T15:00:00.000Z");
    const asked = s(desk.readCarrierEmail({ email }));
    expect(asked).toMatchObject({ outcome: "awaiting-host", question: "Is the UPS package from Example Mart expected Thursday, November 19 going to 12 Scratch Lane?" });
    unchanged(root);
    expect(s(desk.readCarrierEmail({ email, thisProperty: true }))).toMatchObject({ outcome: "recorded", orderId: "ups:1Z999AA10123456784", status: "shipped", expectedBy: "2026-11-19" });
  });

  it("the same email read twice", () => {
    const { desk, root } = setup();
    const email = carrierEmail("fedex-shipped", "2026-11-17T15:00:00.000Z");
    expect(s(desk.readCarrierEmail({ email })).outcome).toBe("recorded");
    const before = JSON.stringify(readPackages(root));
    expect(s(desk.readCarrierEmail({ email }))).toEqual({ outcome: "already-read", orderId: "fedex:123456789012" });
    expect(JSON.stringify(readPackages(root))).toBe(before);
  });

  it("the stored record never holds the email's body or a tracking number in a host's alert", () => {
    const { desk, root, setNow } = setup(ny("2026-11-17", "10:00"));
    s(desk.readCarrierEmail({ email: carrierEmail("fedex-shipped", "2026-11-17T15:00:00.000Z") }));
    expect(JSON.stringify(readPackages(root))).not.toContain("unattended mailbox");
    setNow(ny("2026-11-18", "21:00"));
    for (const alert of desk.dueNotSeen("12 Scratch Lane")) expect(alert.text).not.toContain("123456789012");
  });
});

describe("a carrier's package as an expected delivery", () => {
  it("is listed with its carrier, then flagged once when nothing confirmed it by 9 PM on its day (stepped clock)", () => {
    const { desk, setNow } = setup(ny("2026-11-17", "10:00"));
    s(desk.readCarrierEmail({ email: carrierEmail("fedex-shipped", "2026-11-17T15:00:00.000Z", { authentication: GMAIL_PASS("fedex.com") }) }));
    const listed = s(desk.check());
    expect(listed.expected.find((d: any) => d.orderId === "fedex:123456789012")).toMatchObject({ store: "Sample Linens Co", items: [], expectedBy: "2026-11-18", carrier: { name: "FedEx", status: "shipped" } });
    // Step through its day: nothing at 8:59 PM, the flag at 9 PM, and only once.
    setNow(ny("2026-11-18", "20:59"));
    expect(s(desk.check()).notSeen).toEqual([]);
    setNow(ny("2026-11-18", "21:00"));
    expect(desk.dueNotSeen("12 Scratch Lane").map((alert) => alert.text)).toEqual([
      "A package from Sample Linens Co was expected at 12 Scratch Lane today, and nothing confirmed it arrived by 9 PM. Check its tracking.",
    ]);
    expect(s(desk.check()).notSeen.map((d: any) => d.orderId)).toEqual(["fedex:123456789012"]);
    setNow(ny("2026-11-19", "09:00"));
    const next = s(desk.check());
    expect(next.notSeen).toEqual([]);
    expect(next.waiting.map((d: any) => d.orderId)).toEqual(["fedex:123456789012"]);
  });

  it("a missed delivery is told to the host once, without the tracking number", () => {
    const { desk } = setup(ny("2026-11-18", "19:00"));
    s(desk.readCarrierEmail({ email: carrierEmail("fedex-shipped", "2026-11-17T15:00:00.000Z") }));
    const missed = s(desk.readCarrierEmail({ email: carrierEmail("fedex-missed", "2026-11-18T23:30:00.000Z") }));
    expect(missed).toMatchObject({ outcome: "recorded", status: "attempted", tell: "FedEx tried to deliver the package from Sample Linens Co at 12 Scratch Lane and couldn't. Check its tracking for what happens next." });
    expect(missed.tell).not.toContain("123456789012");
    const again = s(desk.readCarrierEmail({ email: carrierEmail("fedex-missed", "2026-11-18T23:45:00.000Z") }));
    expect(again.tell).toBeUndefined();
    expect(s(desk.check()).expected.find((d: any) => d.orderId === "fedex:123456789012")?.carrier.status).toBe("attempted");
  });

  it("a delivered notice marks the drop seen by tracking, at the carrier's local time, ready to bring in", () => {
    const { desk, root } = setup(ny("2026-11-19", "15:00"));
    s(desk.readCarrierEmail({ email: carrierEmail("ups-scheduled", "2026-11-17T15:00:00.000Z"), thisProperty: true }));
    // Known now, so the town-only delivered email needs no question.
    const delivered = s(desk.readCarrierEmail({ email: carrierEmail("ups-delivered", "2026-11-19T19:20:00.000Z") }));
    expect(delivered).toMatchObject({ outcome: "recorded", status: "delivered", seen: { at: "2026-11-19T19:14:00.000Z", how: "tracking" } });
    const out = s(desk.check());
    expect(out.toBringIn[0]).toMatchObject({ orderId: "ups:1Z999AA10123456784", seen: { how: "tracking" }, carrier: { name: "UPS", status: "delivered", leftAt: "front door" } });
    expect(readPackages(root).arrivals["email:ups:1Z999AA10123456784"]?.seen).toEqual({ at: "2026-11-19T19:14:00.000Z", how: "tracking" });
  });

  it("a delivered USPS notice with this ZIP needs no earlier email, and a camera sighting still replaces it", () => {
    const { desk } = setup(ny("2026-11-18", "12:00"), []);
    const delivered = s(desk.readCarrierEmail({ email: carrierEmail("usps-delivered", "2026-11-18T16:40:00.000Z", { authentication: GMAIL_PASS("usps.com") }) }));
    expect(delivered).toMatchObject({ orderId: "usps:9400100000000000000011", senderChecked: true, seen: { at: "2026-11-18T16:29:00.000Z", how: "tracking" } });
    s(desk.markSeen({ orderId: "usps:9400100000000000000011", how: "camera", at: "2026-11-18T16:31:00.000Z" }));
    expect(s(desk.check()).toBringIn[0].seen).toEqual({ at: "2026-11-18T16:31:00.000Z", how: "camera" });
  });

  it("an older notice read after a newer one doesn't move the package back", () => {
    const { desk } = setup(ny("2026-11-19", "15:00"));
    s(desk.readCarrierEmail({ email: carrierEmail("usps-delivered", "2026-11-18T16:40:00.000Z") }));
    const late = s(desk.readCarrierEmail({ email: carrierEmail("usps-expected", "2026-11-16T15:00:00.000Z") }));
    expect(late.status).toBe("delivered");
  });

  it("the host's saved default person is planned for a carrier's package, and it can be brought in and logged", () => {
    const { desk, root, accountRoot } = setup(ny("2026-11-18", "12:00"), []);
    const people = peopleFor(accountRoot, { now: () => ny("2026-11-18", "12:00") });
    people.savePropertyPeople(PROPERTY_ID, HOST, [{ phone: ANA, role: "cleaner", name: "Ana" }]);
    people.optIn(ANA, PROPERTY_ID);
    s(desk.saveSettings({ bringInHours: 4, person: ANA }));
    // The saved default is planned as soon as the delivered email marks the drop.
    const delivered = s(desk.readCarrierEmail({ email: carrierEmail("usps-delivered", "2026-11-18T16:40:00.000Z") }));
    expect(delivered.visit).toMatchObject({ orderId: "usps:9400100000000000000011", name: "Ana", by: "2026-11-18T20:29:00.000Z" });
    s(desk.markBroughtIn({ orderId: "usps:9400100000000000000011", startedAt: "2026-11-18T16:50:00.000Z", at: "2026-11-18T17:00:00.000Z" }));
    const rows = factsFrom(readRecords(root)).filter((fact) => fact.kind === "package-drop" || fact.kind === "bring-in");
    expect(rows.map((row) => row.kind)).toEqual(["package-drop", "bring-in"]);
    expect(rows[0]).toMatchObject({ task: "Package delivered from USPS", reference: "USPS package ending 0011, seen by tracking", at: "2026-11-18T16:29:00.000Z" });
  });
});

describe("a Supply Core order the notice names", () => {
  const AMAZON = [order("ord_amzn", { store: "Amazon", orderNumber: "112-0000000-0000001", expectedBy: "2026-11-21" })];

  it("is that order's delivery: its carrier day replaces the order's, and no second delivery is listed", () => {
    const { desk } = setup(ny("2026-11-17", "10:00"), AMAZON);
    const shipped = s(desk.readCarrierEmail({ email: carrierEmail("amazon-shipped", "2026-11-17T15:00:00.000Z") }));
    expect(shipped).toMatchObject({ outcome: "recorded", orderId: "ord_amzn", supplyOrder: "ord_amzn", expectedBy: "2026-11-20" });
    const listed = s(desk.check());
    expect(listed.expected.map((d: any) => d.orderId)).toEqual(["ord_amzn"]);
    expect(listed.expected[0]).toMatchObject({ store: "Amazon", items: ["Paper towels x2"], expectedBy: "2026-11-20", carrier: { name: "Amazon", status: "shipped" } });
  });

  it("delivered marks the order seen by tracking and asks for Supply Core's own mark", () => {
    const { desk, root } = setup(ny("2026-11-20", "15:00"), AMAZON);
    s(desk.readCarrierEmail({ email: carrierEmail("amazon-shipped", "2026-11-17T15:00:00.000Z") }));
    const delivered = s(desk.readCarrierEmail({ email: carrierEmail("amazon-delivered", "2026-11-20T18:05:00.000Z") }));
    expect(delivered).toMatchObject({ orderId: "ord_amzn", seen: { at: "2026-11-20T18:05:00.000Z", how: "tracking" } });
    expect(delivered.next).toContain("mark_delivered for Supply Core order ord_amzn");
    expect(readPackages(root).arrivals[supplyKey("ord_amzn")]?.seen?.how).toBe("tracking");
  });
});
