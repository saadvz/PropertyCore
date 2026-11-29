import { describe, expect, it } from "vitest";
import { fixedCodePort } from "../src/cleaner-core/doorPort";
import { openCleanerCore, type CleanerText } from "../src/cleaner-core/core";
import { SCRATCH_TENANTS } from "../src/cleaner-core/tenants";

/**
 * A stay that leaves the calendar and comes back unchanged (saadvz/PropertyCore#324): a platform
 * hiccup, a feed swapped and swapped back, a guest who cancels and rebooks the same dates. Its
 * cleaning was called off and stayed off, with nothing telling the host. Now it comes back and the
 * cleaner is asked again. A cleaning the host called off stays off, and so does a past one.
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

const STAY = stay("stay-back@scratch.test", "20261015", "20261018");
const NEXT = stay("stay-next@scratch.test", "20261018", "20261021");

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

const ID = "stay-back@scratch.test";
type Engine = ReturnType<typeof setUp>["engine"];
const job = (engine: Engine) => engine.jobs().find((item) => item.id === ID);
const sentIds = (engine: Engine, kind: string) => engine.outbox().filter((item) => item.status === "sent" && item.kind === kind).map((item) => item.id);

/** The Oct 18 cleaning is timed and the cleaner said YES. */
async function confirmed() {
  const setup = setUp();
  const { engine } = setup;
  await engine.pollFeed(feed(STAY, NEXT));
  await engine.receive({ id: "host-yes", from: OWNER, text: "YES" });
  await engine.receive({ id: "cleaner-yes", from: CLEANER, text: "YES" });
  await engine.setHostTimes({ checkout: 11 * 60, checkIn: 16 * 60 });
  await engine.receive({ id: "take", from: CLEANER, text: "YES" });
  expect(job(engine)?.status).toBe("confirmed");
  return setup;
}

describe("Cleaner Core: a stay that comes back unchanged (#324)", () => {
  it("brings the cleaning back, keeps the host's times, and asks the cleaner again", async () => {
    const { engine, sent } = await confirmed();
    await engine.pollFeed(feed(NEXT));
    expect(job(engine)?.status).toBe("canceled");
    expect(sent.at(-1)?.kind).toBe("cancel-update");
    const offers = sentIds(engine, "offer").length;

    await engine.pollFeed(feed(STAY, NEXT));
    await engine.runReminders();
    const back = job(engine);
    expect(back?.status).toBe("offered");
    expect(back?.checkoutTime).toMatch(/11:00/);
    expect(back?.nextCheckInTime).toMatch(/4:00/);
    const newOffers = sentIds(engine, "offer").slice(offers);
    expect(newOffers).toHaveLength(1);
    expect(newOffers[0]).toContain(ID);

    const yes = await engine.receive({ id: "take-again", from: CLEANER, text: "YES" });
    expect(yes.reason).toBe("scheduled");
    expect(job(engine)?.status).toBe("confirmed");
    // Still one job for the stay.
    expect(engine.jobs().filter((item) => item.id === ID)).toHaveLength(1);
  });

  it("brings back a cleaning nobody was told about without texting anyone", async () => {
    const { engine, sent } = setUp();
    await engine.pollFeed(feed(STAY, NEXT));
    expect(job(engine)?.status).toBe("discovered");
    await engine.pollFeed(feed(NEXT));
    expect(job(engine)?.status).toBe("canceled");
    const before = sent.length;
    await engine.pollFeed(feed(STAY, NEXT));
    expect(job(engine)?.status).toBe("discovered");
    expect(sent.slice(before).filter((text) => text.to === CLEANER)).toEqual([]);
  });

  it("keeps a cleaning the host called off off when its stay comes back", async () => {
    const { engine } = await confirmed();
    const off = await engine.callOffJob(ID);
    expect(off.calledOff).toBe(true);
    await engine.pollFeed(feed(NEXT));
    const offers = sentIds(engine, "offer").length;
    await engine.pollFeed(feed(STAY, NEXT));
    await engine.runReminders();
    expect(job(engine)?.status).toBe("canceled");
    expect(sentIds(engine, "offer")).toHaveLength(offers);
  });

  it("keeps a cleaning the host called off off while the calendar keeps showing it", async () => {
    const { engine } = await confirmed();
    await engine.callOffJob(ID);
    await engine.pollFeed(feed(STAY, NEXT));
    expect(job(engine)?.status).toBe("canceled");
  });

  it("leaves a past cleaning off when its stay comes back after its checkout day", async () => {
    const { engine, clock } = await confirmed();
    await engine.pollFeed(feed(NEXT));
    expect(job(engine)?.status).toBe("canceled");
    clock.at = new Date("2026-10-19T14:00:00.000Z");
    const offers = sentIds(engine, "offer").length;
    await engine.pollFeed(feed(STAY, NEXT));
    await engine.runReminders();
    expect(job(engine)?.status).toBe("canceled");
    expect(sentIds(engine, "offer").filter((id) => id.includes(ID))).toHaveLength(sentIds(engine, "offer").slice(0, offers).filter((id) => id.includes(ID)).length);
  });
});
