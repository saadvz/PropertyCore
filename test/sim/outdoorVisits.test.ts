import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localTime } from "./clock";
import { writeReport } from "./report";
import { SIM_ZONE, simWorld, type SimProperty, type SimWorld } from "./world";

/**
 * Eight weeks of an outdoor service, verified or flagged against its invoices (saadvz/PropertyCore#239), shown by
 * simulation instead of waiting eight weeks. A lawn vendor has a standing yes for Tuesdays, 9 to 11 AM, from 8
 * December 2026; the property has one outdoor camera. The whole service runs from Monday 30 November to Tuesday 2
 * February on a stepped clock, 30 minutes a step: the schedule makes each visit, the camera's events are counted,
 * the end-of-day check runs at local midnight, and two emailed invoices are matched to the visits.
 *
 * test/outdoorVisits.test.ts runs the same eight weeks on the Fixer desk alone. This one adds everything around it:
 * the service's own clock pass, the agent's tools, the signed camera webhook, the counter, and the path a note
 * takes to the host. Made-up people, 555 numbers, a fake camera.
 */

const SLOW = 600_000;
const HOST = "+15555550100";
const ANA = "+15555550101";
const LAWN = "+15555550160";
const LAWN_EMAIL = "billing@greenlawn.example";
const CAMERA = "sim-cam-porch";
const at = (day: string, time: string) => localTime(day, time, SIM_ZONE);
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** The eight visits: the day the schedule put each on, and what happened at the house that morning. */
const WEEKS = [
  { day: "2026-12-08", story: "Two people at 9:20 and one at 10:35, then DONE", check: "seen" },
  { day: "2026-12-15", story: "Ring's person label at 9:05, no recording, no DONE", check: "seen" },
  { day: "2026-12-22", story: "Only a car going by, no DONE", check: "not-seen" },
  { day: "2026-12-29", story: "Motion twice with no recording, no DONE", check: "no-video" },
  { day: "2027-01-05", story: "Camera offline 8:30 to noon, DONE at 10:30", check: "camera-off" },
  { day: "2027-01-12", story: "One person at 9:15, then DONE", check: "seen" },
  // Tuesday 19 January falls inside a stay, so the schedule moves the visit to Thursday.
  { day: "2027-01-21", story: "One person at 9:25 (moved from Tuesday by a stay)", check: "seen" },
  { day: "2027-01-28", story: "Ring's person label at 9:00, then DONE", check: "seen" },
] as const;

interface OutdoorVisit {
  id: string;
  kind: string;
  who: string;
  window: { from: string; until: string };
  outdoor?: { result: string; final: boolean; seenMinutes?: number; sentence: string };
  arrival?: unknown;
  flags: string[];
}
interface InvoiceReply {
  kept: boolean;
  reason?: string;
  reference?: string;
  ready?: boolean;
  lines?: { date: string; cents: number; status: string; overCents?: number; billedOn?: string }[];
  tellHost?: string;
}

let w: SimWorld;
let p: SimProperty;
let visits: OutdoorVisit[] = [];
const invoices: Record<string, InvoiceReply> = {};
let unpaid: { tellHost: string }[] = [];

beforeAll(async () => {
  w = await simWorld({ start: "2026-11-30T15:00:00.000Z", features: ["visits", "cameras", "outdoor", "invoices"] });
  p = w.addProperty("Scratch Lane");
  w.whenTexted(ANA, /Reply YES to get cleaning texts/, "YES", { afterMinutes: 5 });
  w.whenTexted(LAWN, /Reply YES to get visit details by text/, "YES", { afterMinutes: 15, name: "Green Lawn Co says YES to texts" });
  p.setStays([{ uid: "sim-stay-1", checkIn: "2027-01-18", checkout: "2027-01-20" }]);
  await p.setUpCleaning({ host: HOST, cleaner: ANA, cleanerName: "Ana" });
  await p.connectCameras([{ id: CAMERA, name: "Front porch" }]);
  const pros = await p.setUpFixer([{ name: "Green Lawn Co", trades: ["lawn"], reach: { phone: LAWN, email: LAWN_EMAIL }, prefersText: true, preferredFor: [{ trade: "lawn", rank: 1 }] }]);
  // The host's standing yes: lawn care every 7 days, 9 to 11 AM, outside only, usually $60.
  await p.approved("save_upkeep", { trade: "lawn", what: "Lawn care", schedule: { kind: "every", days: 7 }, leadDays: 2, firstDate: "2026-12-08", standing: { proId: pros["Green Lawn Co"], from: "09:00", until: "11:00", access: "outside", usualCents: 6000 } });

  const cam = (day: string, time: string, name: string, shows: Parameters<SimProperty["motion"]>[1], label: Parameters<SimProperty["motion"]>[2] = "human") => w.at(at(day, time), name, () => p.motion(CAMERA, shows, label));
  const done = (day: string, time: string) => w.at(at(day, time), "Green Lawn Co texts DONE", () => w.textFrom(LAWN, "DONE"));
  cam("2026-12-08", "09:20", "Week 1: two people on the lawn", { people: 2 });
  cam("2026-12-08", "10:35", "", { people: 1 });
  done("2026-12-08", "10:40");
  cam("2026-12-15", "09:05", "Week 2: Ring says a person, and kept no recording", "no-recording", "human");
  cam("2026-12-22", "09:30", "Week 3: only a car goes by", { vehicles: 1 }, "vehicle");
  cam("2026-12-29", "09:10", "Week 4: motion twice, and Ring kept no recording of either", "no-recording", "other_motion");
  cam("2026-12-29", "10:15", "", "no-recording", "other_motion");
  w.at(at("2027-01-05", "08:30"), "Week 5: the camera drops offline", () => p.cameraStatus(CAMERA, "offline"));
  done("2027-01-05", "10:30");
  w.at(at("2027-01-05", "12:00"), "The camera is back", () => p.cameraStatus(CAMERA, "online"));
  cam("2027-01-12", "09:15", "Week 6: one person", { people: 1 });
  done("2027-01-12", "10:45");
  cam("2027-01-21", "09:25", "Week 7: one person, on the Thursday the visit moved to", { people: 1 });
  cam("2027-01-28", "09:00", "Week 8: Ring says a person, and kept no recording", "no-recording", "human");
  done("2027-01-28", "10:20");

  // The vendor's invoices, as the host's agent reads them in the host's mail and passes them on.
  const invoice = (reference: string, lines: { date: string; cents: number }[]) => async () => {
    const total = lines.reduce((sum, line) => sum + line.cents, 0);
    const body = ["Green Lawn Co", `Invoice ${reference}`, "", ...lines.map((line) => `${line.date}  Lawn care  ${usd(line.cents)}`), "", `Total due: ${usd(total)}`, "Thank you!"].join("\n");
    const email = { from: `Green Lawn Co <${LAWN_EMAIL}>`, subject: `Invoice ${reference}`, body, messageId: `<${reference}@greenlawn.example>`, receivedAt: w.clock.iso() };
    invoices[reference] = (await p.call("save_invoice", { email, reference, totalCents: total, lines })).structured as unknown as InvoiceReply;
  };
  w.at(at("2027-01-01", "09:00"), "1 January: December's invoice arrives by email, and the agent has it checked", invoice("GL-2041", WEEKS.slice(0, 4).map((week) => ({ date: week.day, cents: 6000 }))));
  // January's bills 29 December a second time, a Tuesday nobody came (the 19th), and $75 for the 21st.
  w.at(
    at("2027-02-01", "09:00"),
    "1 February: January's invoice arrives by email, and the agent has it checked",
    invoice("GL-2077", [{ date: "2026-12-29", cents: 6000 }, { date: "2027-01-05", cents: 6000 }, { date: "2027-01-12", cents: 6000 }, { date: "2027-01-19", cents: 6000 }, { date: "2027-01-21", cents: 7500 }, { date: "2027-01-28", cents: 6000 }]),
  );

  await w.runUntil(at("2027-02-02", "12:00"), { stepMinutes: 30 });

  for (const [from, to] of [["2026-12-07", "2027-01-04"], ["2027-01-05", "2027-02-02"]] as const) {
    for (const visit of (await p.tool("list_visits", { from, to })).structured!.visits as OutdoorVisit[]) if (visit.kind === "outdoor" && !visits.some((seen) => seen.id === visit.id)) visits.push(visit);
  }
  visits = visits.filter((visit) => visit.window.from < at("2027-02-01", "00:00"));
  unpaid = ((await p.tool("check_fixes")).structured!.invoices ?? []) as { tellHost: string }[];
}, SLOW);

const notes = () => w.hostNews.filter((news) => /^Lawn care with Green Lawn Co was due /.test(news.text));
const dayOf = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: SIM_ZONE }).format(new Date(iso));

afterAll(() => {
  if (!w) return;
  const told = new Map(notes().map((news) => [/was due \w+, (\w+ \d+)/.exec(news.text)?.[1] ?? "", news]));
  const short = (day: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${day}T12:00:00Z`));
  writeReport(w, "outdoor-visits-eight-weeks", {
    title: "Eight weeks of lawn care, checked on the camera and against the invoices (#239)",
    about:
      "A lawn vendor with a standing yes for Tuesdays, 9 to 11 AM, from 8 December 2026 to 28 January 2027, at a property with one outdoor camera. The whole service ran on a simulated clock, 30 minutes a step. The camera events, the vendor's texts and the two invoices are made up.",
    found: [
      "The schedule made all eight visits on its own, with no door code and no question to the host. The Tuesday inside a stay moved to that Thursday.",
      "Five visits were seen on the camera. Three were not, and the host heard about each at midnight that night: one where nobody was seen, one where Ring kept no recording of the motion, one where the camera was offline. The last two say the camera can't tell.",
      "December's invoice: 2 of 4 visits check out. January's: 3 of 6. It was caught billing 29 December a second time, a Tuesday with no visit, and $15 over the usual price for one visit.",
      "The host is told this before paying, through their agent. Nothing was paid and no text about an invoice went to anyone.",
    ],
    tables: [
      {
        heading: "Week by week",
        columns: ["Visit", "What happened (made up)", "Camera check", "Host told at midnight"],
        rows: WEEKS.map((week, index) => [short(week.day), week.story, visits[index]?.outdoor?.result ?? "no visit", told.get(short(week.day))?.text ?? "nothing"]),
      },
      {
        heading: "The invoices",
        columns: ["Invoice", "Billed day", "Amount", "Result"],
        rows: Object.entries(invoices).flatMap(([reference, reply]) => (reply.lines ?? []).map((line) => [reference, short(line.date), usd(line.cents), line.overCents ? `${line.status}, ${usd(line.overCents)} over the usual price` : line.status])),
      },
    ],
    timeZone: SIM_ZONE,
    hide: ["wake", "log", "tool"],
  });
  w.close();
});

describe("eight weeks of outdoor visits against the invoices (#239), simulated", () => {
  it("makes each week's visit from the schedule alone, and moves the one that falls inside a stay", () => {
    expect(visits.map((visit) => [visit.who, dayOf(visit.window.from), visit.window.from, visit.window.until])).toEqual(WEEKS.map((week) => ["Green Lawn Co", week.day, at(week.day, "09:00"), at(week.day, "11:00")]));
    // The vendor hears each time once, the midnight its lead time opens, and is never given a code.
    const heads = w.textsTo(LAWN).filter((body) => /lawn care at 12 Scratch Lane is on /.test(body));
    expect(heads.length).toBeGreaterThanOrEqual(WEEKS.length);
    expect(heads.every((body) => body.includes("No door code is needed: the work is outside."))).toBe(true);
    expect(w.textsTo(LAWN).filter((body) => /code is \d|Door code:/.test(body))).toEqual([]);
  });

  it("checks every visit on the camera: seen, not seen, or can't tell", () => {
    expect(visits.map((visit) => visit.outdoor?.result)).toEqual(WEEKS.map((week) => week.check));
    expect(visits.every((visit) => visit.outdoor?.final === true)).toBe(true);
    // Two sightings give how long someone was seen for. A sighting supports the visit; it is never an arrival.
    expect(visits[0]!.outdoor!.seenMinutes).toBe(75);
    expect(visits.map((visit) => visit.arrival)).toEqual(WEEKS.map(() => undefined));
    expect(visits.map((visit) => visit.flags)).toEqual(WEEKS.map((week) => (week.check === "seen" ? [] : ["not-seen"])));
  });

  it("tells the host at midnight after each visit nobody was seen at, and not after the others", () => {
    expect(notes().map((news) => [news.at, news.text])).toEqual([
      [at("2026-12-23", "00:00"), "Lawn care with Green Lawn Co was due Tue, Dec 22, 9 to 11 AM. Nobody was seen on the Front porch camera between 8 AM and 12 PM. No DONE came from Green Lawn Co. A camera can miss someone at the far side of a yard, so check before you pay for this visit."],
      [at("2026-12-30", "00:00"), "Lawn care with Green Lawn Co was due Tue, Dec 29, 9 to 11 AM. Nobody was seen, but the Front porch camera noted motion 2 times then without keeping video, so I can't tell whether they came. No DONE came from Green Lawn Co."],
      [at("2027-01-06", "00:00"), "Lawn care with Green Lawn Co was due Tue, Jan 5, 9 to 11 AM. Nobody was seen, but the Front porch camera was offline for part of that time, so I can't tell whether they came. Green Lawn Co said it was done."],
    ]);
  });

  it("matches December's invoice to the visits: two check out, one wasn't seen, one can't be told", () => {
    const december = invoices["GL-2041"]!;
    expect(december).toMatchObject({ kept: true, reference: "GL-2041", ready: false });
    expect(december.lines!.map((line) => [line.date, line.status])).toEqual([["2026-12-08", "verified"], ["2026-12-15", "verified"], ["2026-12-22", "not-seen"], ["2026-12-29", "cant-tell"]]);
    expect(december.tellHost).toMatch(/^Green Lawn Co's invoice GL-2041 is \$240 for 4 visits\. 2 of 4 check out\./);
  });

  it("keeps a second invoice from the same vendor, and catches a day billed twice, a day nobody came, and a price over the usual", () => {
    const january = invoices["GL-2077"]!;
    expect(january).toMatchObject({ kept: true, reference: "GL-2077", ready: false });
    expect(january.lines!.map((line) => [line.date, line.status])).toEqual([["2026-12-29", "billed-before"], ["2027-01-05", "cant-tell"], ["2027-01-12", "verified"], ["2027-01-19", "no-visit"], ["2027-01-21", "verified"], ["2027-01-28", "verified"]]);
    expect(january.lines![0]!.billedOn).toBe("GL-2041");
    expect(january.lines![4]!.overCents).toBe(1500);
    expect(january.tellHost).toMatch(/^Green Lawn Co's invoice GL-2077 is \$375 for 6 visits\. 3 of 6 check out\./);
  });

  it("leaves both invoices for the host to see before they pay, and texts nobody about them", () => {
    expect(unpaid.map((invoice) => invoice.tellHost)).toEqual([invoices["GL-2041"]!.tellHost, invoices["GL-2077"]!.tellHost]);
    expect(w.texts().filter((text) => /invoice/i.test(text.body))).toEqual([]);
  });
});
