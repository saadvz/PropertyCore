import { describe, expect, it } from "vitest";
import { fixedCodePort } from "../src/cleaner-core/doorPort";
import { openCleanerCore, type CleanerText } from "../src/cleaner-core/core";
import { SCRATCH_TENANTS } from "../src/cleaner-core/tenants";

/**
 * Two cleanings checking out the same day (saadvz/PropertyCore#323, seen 28 Nov on the test property).
 * An earlier cleaning's door code went out, but the cleaner never texted START or DONE. Then a new
 * stay checking out the same day made a second cleaning. The host's times went to the earlier one,
 * and the new one got no times and no offer. Now the times go to the new cleaning, and the earlier
 * one is set aside, so the next "guests have left", START and DONE are for the new one.
 */

const ADDRESS = "12 Scratch Lane, Teaneck, NJ 07666";
const OWNER = "+15555550100";
const CLEANER = "+15555550101";
const lane = SCRATCH_TENANTS[0];
if (!lane) throw new Error("Scratch Lane is missing");

function stay(uid: string, start: string, end: string): string {
  return ["BEGIN:VEVENT", "DTSTAMP:20261014T150000Z", `UID:${uid}`, "SEQUENCE:1", `DTSTART;VALUE=DATE:${start}`, `DTEND;VALUE=DATE:${end}`, "SUMMARY:Reserved", "STATUS:CONFIRMED", "END:VEVENT"].join("\r\n");
}

function feed(...stays: string[]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Scratch//EN", ...stays, "END:VCALENDAR", ""].join("\r\n");
}

const FIRST = stay("stay-first@scratch.test", "20261015", "20261018");
const SECOND = stay("stay-second@scratch.test", "20261016", "20261018");

function setUp() {
  const sent: CleanerText[] = [];
  const clock = { at: new Date("2026-10-14T15:00:00.000Z") };
  const engine = openCleanerCore({
    enabled: true,
    property: { id: "prop_12_scratch_lane", address: ADDRESS, timeZone: "America/New_York" },
    ownerPhone: OWNER,
    cleaner: { phone: CLEANER, approved: true },
    access: fixedCodePort(lane!.pin),
    hostName: "Scratch",
    consented: true,
    sink: {
      async send(text: CleanerText) {
        sent.push(text);
      },
    },
    now: () => clock.at,
    groupChat: { hostName: "Cory", cleanerName: "Maria" },
  });
  return { engine, sent, clock };
}

/** The first cleaning (checkout Oct 18) is timed and taken, and its door code went out. Nobody texts START or DONE. */
async function firstCodeOut() {
  const setup = setUp();
  const { engine, clock } = setup;
  await engine.pollFeed(feed(FIRST));
  await engine.receive({ id: "host-yes", from: OWNER, text: "YES" });
  await engine.receive({ id: "cleaner-yes", from: CLEANER, text: "YES" });
  await engine.setHostTimes({ checkout: 11 * 60, checkIn: 16 * 60 });
  await engine.receive({ id: "y-offer-1", from: CLEANER, text: "YES" });
  clock.at = new Date("2026-10-18T15:30:00.000Z");
  await engine.hostDeparture("left-1");
  const jobs = engine.jobs();
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.status).toBe("cleared");
  return setup;
}

/** A second stay checking out the same day comes in, and the first one leaves the calendar. */
async function secondSameDay() {
  const setup = await firstCodeOut();
  const { engine, clock } = setup;
  clock.at = new Date("2026-10-18T16:00:00.000Z");
  await engine.pollFeed(feed(SECOND));
  const [first, second] = engine.jobs();
  expect(first?.id).toBe("stay-first@scratch.test");
  expect(first?.status).toBe("cleared");
  expect(second?.id).toBe("stay-second@scratch.test");
  expect(second?.status).toBe("discovered");
  return setup;
}

type Engine = ReturnType<typeof setUp>["engine"];
const byId = (engine: Engine, id: string) => engine.jobs().find((job) => job.id === id);
/** The sent outbox ids of one kind, in order. An id names its cleaning, never a code. */
const sentIds = (engine: Engine, kind: string) => engine.outbox().filter((item) => item.status === "sent" && item.kind === kind).map((item) => item.id);

describe("Cleaner Core: two cleanings checking out the same day (#323)", () => {
  it("gives the host's times to the new cleaning and offers it", async () => {
    const { engine, sent } = await secondSameDay();
    const before = sent.length;
    const offersBefore = sentIds(engine, "offer").length;
    await engine.setHostTimes({ checkout: 12 * 60, checkIn: 17 * 60 });
    const first = byId(engine, "stay-first@scratch.test");
    const second = byId(engine, "stay-second@scratch.test");
    // The earlier cleaning keeps its own times and stays as it was. Its code isn't sent again.
    expect(first?.checkoutTime).toMatch(/11:00/);
    expect(first?.status).toBe("cleared");
    expect(first?.setAside).toBe(true);
    expect(second?.checkoutTime).toMatch(/12:00/);
    expect(second?.status).toBe("offered");
    expect(second?.setAside).toBeUndefined();
    const offers = sentIds(engine, "offer").slice(offersBefore);
    expect(offers).toHaveLength(1);
    expect(offers[0]).toContain("stay-second@scratch.test");
    expect(sent.slice(before).map((text) => text.kind)).toEqual(["offer"]);
  });

  it("sends the new cleaning's code on the next 'guests have left', and START and DONE finish it", async () => {
    const { engine, sent, clock } = await secondSameDay();
    await engine.setHostTimes({ checkout: 12 * 60, checkIn: 17 * 60 });
    await engine.receive({ id: "y-offer-2", from: CLEANER, text: "YES" });
    expect(byId(engine, "stay-second@scratch.test")?.status).toBe("awaiting_departure");

    clock.at = new Date("2026-10-18T16:30:00.000Z");
    const before = sentIds(engine, "pin").length;
    const left = await engine.hostDeparture("left-2");
    expect(left.reason).toBe("departure");
    const pins = sentIds(engine, "pin").slice(before);
    expect(pins).toHaveLength(1);
    expect(pins[0]).toContain("stay-second@scratch.test");
    expect(sent.some((text) => text.kind === "pin" && text.to !== CLEANER)).toBe(false);
    expect(byId(engine, "stay-second@scratch.test")?.status).toBe("cleared");

    const start = await engine.receive({ id: "start-2", from: CLEANER, text: "START" });
    expect(start.sent.map((text) => text.body)).toEqual(["Got it, cleaning started."]);
    expect(byId(engine, "stay-second@scratch.test")?.status).toBe("in_progress");
    await engine.receive({ id: "done-2", from: CLEANER, text: "DONE" });
    expect(byId(engine, "stay-second@scratch.test")?.status).toBe("done");
    // The set-aside cleaning is never marked done for the cleaner.
    expect(byId(engine, "stay-first@scratch.test")?.status).toBe("cleared");
    expect(byId(engine, "stay-first@scratch.test")?.setAside).toBe(true);
  });

  it("still takes a late DONE for the earlier cleaning while the new one's code hasn't gone out", async () => {
    const { engine } = await secondSameDay();
    await engine.setHostTimes({ checkout: 12 * 60, checkIn: 17 * 60 });
    const done = await engine.receive({ id: "done-1", from: CLEANER, text: "DONE" });
    expect(done.reason).toBe("done");
    expect(byId(engine, "stay-first@scratch.test")?.status).toBe("done");
    expect(byId(engine, "stay-second@scratch.test")?.status).toBe("offered");
  });

  it("names nothing as set aside while the earlier cleaning is the only one", async () => {
    const { engine } = await firstCodeOut();
    expect(engine.jobs()[0]?.setAside).toBeUndefined();
    // With no cleaning left to time, the host's times change nothing.
    const sent = await engine.setHostTimes({ checkout: 12 * 60, checkIn: 17 * 60 });
    expect(sent).toEqual([]);
    expect(engine.jobs()[0]?.checkoutTime).toMatch(/11:00/);
    expect(engine.jobs()[0]?.status).toBe("cleared");
  });

  it("sets aside a cleaning from an earlier day once a later one has its times", async () => {
    const { engine, clock } = await firstCodeOut();
    // Days later, a new stay checks out Oct 22. The cleaner never texted DONE for Oct 18.
    clock.at = new Date("2026-10-20T14:00:00.000Z");
    await engine.pollFeed(feed(FIRST, stay("stay-later@scratch.test", "20261019", "20261022")));
    await engine.setHostTimes({ checkout: 11 * 60, checkIn: 16 * 60 });
    expect(byId(engine, "stay-later@scratch.test")?.status).toBe("offered");
    expect(byId(engine, "stay-first@scratch.test")?.setAside).toBe(true);
    await engine.receive({ id: "y-later", from: CLEANER, text: "YES" });
    clock.at = new Date("2026-10-22T15:30:00.000Z");
    const before = sentIds(engine, "pin").length;
    await engine.hostDeparture("left-later");
    const pins = sentIds(engine, "pin").slice(before);
    expect(pins).toHaveLength(1);
    expect(pins[0]).toContain("stay-later@scratch.test");
  });

  it("keeps a cleaning from today in progress when a later day's cleaning gets its times", async () => {
    const { engine } = await firstCodeOut();
    // The same day as the first cleaning, a stay checking out Oct 22 comes in and is timed.
    await engine.pollFeed(feed(FIRST, stay("stay-later@scratch.test", "20261019", "20261022")));
    await engine.setHostTimes({ checkout: 11 * 60, checkIn: 16 * 60 });
    expect(byId(engine, "stay-first@scratch.test")?.setAside).toBeUndefined();
    const done = await engine.receive({ id: "done-1", from: CLEANER, text: "DONE" });
    expect(done.reason).toBe("done");
    expect(byId(engine, "stay-first@scratch.test")?.status).toBe("done");
  });
});
