import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeReport } from "./report";
import { SIM_ZONE, simWorld, type KeypadResult, type SimProperty, type SimWorld } from "./world";

/**
 * The crew's code across three days (saadvz/PropertyCore#243), shown by simulation instead of waiting for the days
 * to pass. A crew is booked Monday to Wednesday, 8 AM to 5 PM, on a property with connected locks. The service runs
 * from the Friday before to the Thursday after on a stepped clock, 15 minutes a step, and the crew lead types the
 * code at the door at set times. Made-up people, 555 numbers, a fake lock; the code's digits are never printed.
 */

const SLOW = 300_000;
const HOST = "+15555550100";
const ANA = "+15555550101";
const JOE = "+15555550142";
const DOOR = "sim-front-door";
const CREW = { firstDay: "2026-12-07", lastDay: "2026-12-09", workdays: ["MON", "TUE", "WED"], start: "08:00", end: "17:00" };
/** 8 AM to 5 PM in New York in December. */
const WINDOW = (day: 7 | 8 | 9) => ({ from: `2026-12-0${day}T13:00:00.000Z`, until: `2026-12-0${day}T22:00:00.000Z` });

let w: SimWorld;
let p: SimProperty;
let jobId: string;
/** The crew code's name on the lock, kept from when it was made, so a press after it's gone still names it. */
let codeName = "";
const presses: Record<string, KeypadResult> = {};
/** The code's value and window as the lock held them at set moments. The value is compared, never shown. */
const held: Record<string, { code: string; window: { from: string; until: string } } | undefined> = {};

beforeAll(async () => {
  w = await simWorld({ start: "2026-12-04T15:00:00.000Z", features: ["locks", "visits"] });
  p = w.addProperty("Scratch Lane");
  await p.setUpCleaning({ host: HOST, cleaner: ANA, cleanerName: "Ana" });
  await p.connectDoors([{ id: DOOR, name: "Front door" }], { pros: "automatic" });
  const pros = await p.setUpFixer([{ name: "Joe's Builders", trades: ["handyman"], reach: { phone: JOE }, prefersText: true, preferredFor: [{ trade: "handyman", rank: 1 }] }]);

  // The host's agent books the crew: the job, its schedule, the pro's offer, and the host's yes with a door code.
  jobId = String((await p.tool("open_job", { trade: "handyman", what: "Redo the deck", urgency: "flexible", source: "host" })).structured!.jobId);
  await p.tool("check_fixes");
  const plan = await p.approved("save_crew_schedule", { jobId, ...CREW });
  const span = plan.structured!.span as { from: string; until: string };
  const contactToken = String((await p.tool("contact_pro", { jobId, to: pros["Joe's Builders"], how: "call" })).structured!.contactToken);
  await p.tool("record_contact", { contactToken, outcome: "booked", ...span, estimateCents: 400000 });
  await p.approved("approve_booking", { jobId, access: "code", confirmedVia: "call" });

  const look = (name: string) => () => {
    const code = p.codesOn(DOOR)[0];
    if (code) codeName = code.name;
    held[name] = code ? { code: code.code, window: code.window } : undefined;
  };
  const press = (name: string, who = "Joe") => async () => void (presses[name] = await p.keypad(DOOR, codeName, who));

  w.at("2026-12-04T15:20:00.000Z", "Friday: Joe replies YES to the invite", () => w.textFrom(JOE, "YES"));
  w.lookAt("2026-12-06T22:59:00.000Z", look("before"));
  w.at("2026-12-06T23:00:00.000Z", "Sunday 6 PM: the crew's code is tried the evening before", press("sundayEvening", "Someone"));
  w.at("2026-12-07T13:10:00.000Z", "Monday 8:10 AM: Joe arrives", press("monday"));
  w.lookAt("2026-12-07T18:00:00.000Z", look("monday"));
  w.at("2026-12-07T22:30:00.000Z", "Monday 5:30 PM: Joe tries the code after hours", press("mondayEvening"));
  w.at("2026-12-08T08:00:00.000Z", "Tuesday 3 AM: the code is tried overnight", press("overnight", "Someone"));
  w.at("2026-12-08T13:20:00.000Z", "Tuesday 8:20 AM: Joe arrives", press("tuesday"));
  w.lookAt("2026-12-08T18:00:00.000Z", look("tuesday"));
  w.at("2026-12-09T15:00:00.000Z", "Wednesday 10 AM: Joe arrives two hours late", press("wednesday"));
  w.lookAt("2026-12-09T18:00:00.000Z", look("wednesday"));
  w.lookAt("2026-12-10T13:59:00.000Z", look("after"));
  w.at("2026-12-10T14:00:00.000Z", "Thursday 9 AM: Joe tries the code after the job", press("thursday"));
  await w.runUntil("2026-12-10T20:00:00.000Z", { stepMinutes: 15 });
}, SLOW);

afterAll(() => {
  if (!w) return;
  writeReport(w, "crew-code-three-days", {
    title: "The crew's door code across three days (#243)",
    about: "A crew booked Monday 7 to Wednesday 9 December, 8 AM to 5 PM, at a property with a connected lock. The service ran from Friday 4 to Thursday 10 December on a simulated clock, 15 minutes a step.",
    found: [
      "One code for the crew lead, the same digits all three days.",
      "It opened the door only inside each workday's 8 AM to 5 PM. The evening before, after hours, overnight and after the job, the lock stayed shut.",
      "The code moved to the next workday when each day ended, and came off the lock at 5 PM on the last day.",
      "The code went to the crew lead by text once, on the first morning.",
      "Each day's arrival is in the visit record from the lock: 8:10 AM, 8:20 AM and 10 AM. Wednesday is marked late, and the host was told at 8:30 AM that nobody had come in.",
    ],
    timeZone: SIM_ZONE,
  });
  w.close();
});

describe("the crew's code across three days (#243), simulated", () => {
  it("is one code, live only in the current workday's window, and gone after the last", () => {
    expect(held.before?.window).toEqual(WINDOW(7));
    expect(held.monday?.window).toEqual(WINDOW(7));
    expect(held.tuesday?.window).toEqual(WINDOW(8));
    expect(held.wednesday?.window).toEqual(WINDOW(9));
    expect(held.after).toBeUndefined();
    // The same digits every day: the crew lead is told the code once.
    expect(new Set([held.before?.code, held.monday?.code, held.tuesday?.code, held.wednesday?.code]).size).toBe(1);
    // It moved at 5 PM each day and came off at 5 PM on the last: the first clock round after each window ends.
    const moves = w.timeline.filter((entry) => entry.kind === "lock-code").map((entry) => entry.at);
    expect(moves.slice(1)).toEqual(["2026-12-07T22:00:00.000Z", "2026-12-08T22:00:00.000Z", "2026-12-09T22:00:00.000Z"]);
  });

  it("opens the door inside each workday and never outside it", () => {
    expect(presses.monday).toEqual({ opened: true, codeName });
    expect(presses.tuesday).toEqual({ opened: true, codeName });
    expect(presses.wednesday).toEqual({ opened: true, codeName });
    expect(presses.sundayEvening).toEqual({ opened: false, why: "outside-window" });
    expect(presses.mondayEvening).toEqual({ opened: false, why: "outside-window" });
    expect(presses.overnight).toEqual({ opened: false, why: "outside-window" });
    expect(presses.thursday).toEqual({ opened: false, why: "no-such-code" });
  });

  it("texts the code to the crew lead once, on the first morning, with the crew's hours", () => {
    const code = held.monday!.code;
    const withCode = w.texts().filter((text) => text.body.includes(code));
    expect(withCode.map((text) => text.to)).toEqual([JOE]);
    expect(withCode[0]!.body).toMatch(/It works only on the crew's workdays, Mon, Tue, Wed, from 8 AM to 5 PM\./);
    const sentAt = w.timeline.find((entry) => entry.kind === "text-out" && entry.text.includes(code))!.at;
    expect(sentAt).toBe("2026-12-07T13:00:00.000Z");
    // Nobody else ever saw it, and no other text carried it.
    expect(w.texts().filter((text) => text.to !== JOE && text.body.includes(code))).toEqual([]);
  });

  it("records each day's attendance from the lock, and tells the host on the morning nobody came in", async () => {
    const listed = await p.tool("list_visits", { from: "2026-12-06", to: "2026-12-10" });
    const visits = listed.structured!.visits as { id: string; kind: string; who: string; lock: boolean; arrival?: { source: string; local: string }; flags: string[] }[];
    expect(visits.map((visit) => [visit.id, visit.kind, visit.who, visit.lock, visit.arrival?.source, visit.arrival?.local, visit.flags])).toEqual([
      [`crew:${jobId}:2026-12-07`, "crew-day", "Joe's Builders", true, "lock", "8:10 AM", []],
      [`crew:${jobId}:2026-12-08`, "crew-day", "Joe's Builders", true, "lock", "8:20 AM", []],
      [`crew:${jobId}:2026-12-09`, "crew-day", "Joe's Builders", true, "lock", "10 AM", ["late"]],
    ]);
    const told = w.hostNews.map((news) => [news.at, news.text]);
    expect(told).toContainEqual(["2026-12-07T13:00:00.000Z", "Joe's Builders got the door code by text at 8:00."]);
    // Told once, 30 minutes after Wednesday's start, and not on the days Joe was in on time.
    expect(told.filter(([, text]) => text!.startsWith("No one from"))).toEqual([["2026-12-09T13:30:00.000Z", "No one from Joe's Builders's crew has come in yet. Work was due to start at 8 AM."]]);
  });

  it("keeps every code out of the timeline a person reads", () => {
    const page = w.timeline.map((entry) => w.redact(entry.text)).join("\n");
    expect(page).not.toContain(held.monday!.code);
    expect(page).toContain("the door code for 12 Scratch Lane is [code]");
  });
});
