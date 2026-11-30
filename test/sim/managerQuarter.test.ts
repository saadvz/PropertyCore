import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, staysFrom, type SimStay } from "./calendar";
import { writeReport } from "./report";
import { SIM_LINE, SIM_ZONE, simWorld, type KeypadResult, type SimProperty, type SimWorld } from "./world";

/**
 * A quarter of turnovers with a made-up house manager (saadvz/PropertyCore#240), shown by simulation instead of
 * waiting three months. Dana Reyes is the manager and Cleaner Core's cleaner; Lee Park and Sam Ortiz are her crew.
 * Each has their own code on the lock, live only during turnovers. The service runs from 30 Nov 2026 to 1 Mar 2027 on
 * a stepped clock. Every turnover is entered on the crew's own codes, DONE comes with photos, and the door is locked
 * from outside. Two turnovers are made to miss the made-up standard. In a gap between stays the hall thermostat reads
 * too cold, the host sends a neighbour in with an urgent visit code, and that visit is logged. Made-up people, 555
 * numbers, fake lock and thermostat; no code digits are printed.
 */

const SLOW = 600_000;
const HOST = "+15555550100";
const DANA = "+15555550111";
const LEE = "+15555550112";
const SAM = "+15555550113";
const PAT = "+15555550120";
const DOOR = "sim-front-door";
const THERMO = "sim-hall-thermostat";

/** About a quarter of stays: nights and gap nights after each. Gap 0 is a same-day turnover. */
const PLAN: [number, number][] = [
  [3, 0], [4, 1], [2, 0], [3, 2], [5, 0], [3, 1], [2, 0], [4, 3], [3, 0], [2, 1], [4, 0], [3, 2], [6, 0],
  [3, 1], [2, 0], [4, 1], [3, 0], [2, 2], [3, 0], [4, 1], [3, 0], [2, 1], [4, 0], [3, 1], [2, 0], [3, 0],
];
const STAYS: SimStay[] = staysFrom("2026-11-28", PLAN);
/** The turnovers: every checkout in the quarter. */
const CHECKOUTS = STAYS.map((stay) => stay.checkout).filter((day) => day >= "2026-12-01" && day <= "2027-02-28");
/** Who goes in for each turnover, in turn. */
const ROTA: ("Lee Park" | "Sam Ortiz" | "Dana Reyes")[][] = [["Lee Park", "Sam Ortiz"], ["Lee Park"], ["Sam Ortiz", "Dana Reyes"], ["Lee Park", "Dana Reyes"]];
/** The turnovers made to miss the standard: in 70 minutes late, and DONE with one photo. */
const LATE = CHECKOUTS[4]!;
const ONE_PHOTO = CHECKOUTS[11]!;
/** 11 AM in New York in winter. */
const at = (day: string, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + ((h + 5) * 60 + m) * 60_000).toISOString();
};
/** A gap day with no stay, for the cold-house alert: the morning after a checkout with a gap after it. */
const GAP_DAY = (() => {
  const index = STAYS.findIndex((stay, i) => i > 8 && STAYS[i + 1] && STAYS[i + 1]!.checkIn > addDays(stay.checkout, 1));
  return addDays(STAYS[index]!.checkout, 1);
})();

let w: SimWorld;
let p: SimProperty;
const presses: KeypadResult[] = [];
let urgentVisitId = "";

const grants = () => JSON.parse(readFileSync(join(p.root, "door-grants.json"), "utf8")).grants as { flow: string; jobId: string; codeName: string; label?: string }[];
const codeOf = (name: string) => grants().find((grant) => grant.flow === "standing" && grant.label === name)!.codeName;

beforeAll(async () => {
  w = await simWorld({ start: "2026-11-30T15:00:00.000Z", features: ["locks", "visits", "oversight", "manager", "hours"] });
  p = w.addProperty("Scratch Lane");
  p.setStays(STAYS);
  await p.setUpCleaning({ host: HOST, cleaner: DANA, cleanerName: "Dana Reyes" });
  await w.textFrom(HOST, "YES");
  await w.textFrom(DANA, "YES");
  await p.connectDoors([{ id: DOOR, name: "Front door" }], { cleaners: "automatic" });
  // The hall thermostat is in the host's account at the lock partner too, and the host keeps an eye on it.
  w.lockPartner.addDevice(w.accountId, { id: THERMO, name: "Hall thermostat", kind: "thermostat" });
  await p.approved("save_locks", { doors: [DOOR], sensors: [THERMO] });

  // The manager and her crew, each with their own code, after their own YES.
  for (const [name, phone, role] of [["Dana Reyes", DANA, "manager"], ["Lee Park", LEE, "crew"], ["Sam Ortiz", SAM, "crew"]] as const) {
    await p.approved("add_standing_code", { name, phone, role });
    await w.textFrom(phone, "YES");
  }

  // Dana says YES to each cleaning she's offered, and the host to each "is checkout still 11 AM?", as they would.
  let answered = 0;
  let confirmed = 0;
  const each = async () => {
    // The host answers each in chat with the usual times, and the agent saves them. Only once the cleaning before
    // it is done: confirm_times times the next open turnover, which until then is the one still being cleaned.
    const asks = w.hostNews.filter((news) => /^Is (checkout|check-in) at .* still /.test(news.text)).length;
    const toDana = w.textsTo(DANA);
    const open = toDana.filter((text) => text.startsWith("Cleaning is scheduled for")).length - toDana.filter((text) => text === "Thanks, cleaning marked done.").length;
    if (asks > confirmed && open <= 0) {
      confirmed = asks;
      await p.tool("confirm_times", { checkout: "11:00", checkIn: "16:00" });
    }
    const offers = w.textsTo(DANA).filter((text) => /Reply YES to schedule it/.test(text)).length;
    if (offers > answered) {
      answered = offers;
      await w.textFrom(DANA, "YES");
    }
  };

  let sid = 0;
  CHECKOUTS.forEach((day, index) => {
    const crew = ROTA[index % ROTA.length]!;
    const first = day === LATE ? "12:10" : "11:05";
    crew.forEach((name, i) => {
      const when = i === 0 ? first : day === LATE ? "12:25" : "11:20";
      w.at(at(day, when), `${day}: ${name} types their own code`, async () => void presses.push(await p.keypad(DOOR, codeOf(name), name)));
    });
    const photos = day === ONE_PHOTO ? 1 : 3;
    w.at(at(day, "13:30"), `${day}: Dana texts DONE with ${photos} photo${photos === 1 ? "" : "s"}`, async () => {
      const media: Record<string, string> = { NumMedia: String(photos) };
      for (let n = 0; n < photos; n += 1) Object.assign(media, { [`MediaUrl${n}`]: `https://api.twilio.com/sim/${day}/${n}`, [`MediaContentType${n}`]: "image/jpeg" });
      const res = await w.m.twilio("/webhooks/twilio/cleaner-core", { MessageSid: `SMsimdone${++sid}`, From: DANA, To: SIM_LINE, Body: "DONE", SmsStatus: "received", ...media });
      if (res.status !== 200) throw new Error(`DONE answered ${res.status}`);
    });
    w.at(at(day, "13:35"), `${day}: the crew locks up`, () => p.lockUp(DOOR, crew[0]));
  });

  // The empty house: the thermostat reads too cold at 6:40 AM, the host sends Pat in at 7, Pat is in at 7:40 and out at 8:15.
  w.at(at(GAP_DAY, "06:40"), `${GAP_DAY}: the hall thermostat reads too cold`, async () => {
    const event = w.lockPartner.webhook({ id: "sim-thermo-cold", kind: "sensor-alert", partnerType: "thermostat.temperature_threshold_exceeded", at: w.clock.iso(), deviceId: THERMO, customerKey: w.accountId, sensor: { reading: "too-cold", celsius: 3.5, limitCelsius: 4 } });
    const res = await w.m.app.http("/webhooks/seam", { method: "POST", headers: { "content-type": "application/json", ...event.headers }, body: event.body });
    if (res.status !== 200) throw new Error(`The thermostat event answered ${res.status}`);
  });
  w.at(at(GAP_DAY, "07:00"), `${GAP_DAY}: the host sends Pat Kim, a neighbour, in`, async () => {
    const saved = await p.approved("urgent_visit", { who: "Pat Kim", phone: PAT, reason: "Hall thermostat too cold" });
    urgentVisitId = String((saved.structured?.visit as { id: string }).id);
  });
  w.at(at(GAP_DAY, "07:40"), `${GAP_DAY}: Pat types their own visit code`, async () => {
    const code = grants().find((grant) => grant.flow === "visit" && grant.jobId === urgentVisitId)!.codeName;
    presses.push(await p.keypad(DOOR, code, "Pat Kim"));
  });
  w.at(at(GAP_DAY, "08:15"), `${GAP_DAY}: Pat locks up`, () => p.lockUp(DOOR, "Pat Kim"));

  await w.runUntil("2027-03-01T23:00:00.000Z", { stepMinutes: 30, each });
}, SLOW);

afterAll(() => {
  if (!w) return;
  writeReport(w, "manager-quarter", {
    title: "A quarter of turnovers with a house manager (#240)",
    about: `A made-up manager (Dana Reyes) and crew (Lee Park, Sam Ortiz) ran ${CHECKOUTS.length} turnovers from 1 Dec 2026 to 28 Feb 2027 on the made-up standard, on a simulated clock, 30 minutes a step. On ${GAP_DAY} the empty house's thermostat read too cold and a neighbour was sent in.`,
    found: [
      "Every turnover was logged to named crew members on their own codes, with each person's time on site.",
      "Crew codes opened the door only during turnovers.",
      "The two turnovers made to miss the standard were flagged with what they missed: a late arrival (so also short of the 90 minutes on site), and DONE with one photo.",
      "The cold-house alert reached the host once, the neighbour got their own code for two hours, and their visit is in the hours log.",
    ],
    timeZone: SIM_ZONE,
  });
  w.close();
});

type Check = { date: string; status: string; crew: { name: string; minutes?: number }[]; unnamed: unknown[]; minutes?: number; results: { rule: string; ok: boolean }[] };

describe("a quarter of turnovers with a house manager (#240), simulated", () => {
  it("logs every turnover over the quarter to named crew members, with time on site", async () => {
    const reply = await p.tool("turnover_checks", { from: "2026-12-01", to: "2027-02-28" });
    const checks = reply.structured!.turnovers as Check[];
    expect(checks.map((check) => check.date)).toEqual(CHECKOUTS);
    expect(CHECKOUTS.length).toBeGreaterThanOrEqual(20);
    for (const [index, check] of checks.entries()) {
      const crew = ROTA[index % ROTA.length]!;
      expect(check.crew.map((person) => person.name), check.date).toEqual(crew);
      expect(check.unnamed, check.date).toEqual([]);
      for (const person of check.crew) expect(person.minutes, `${check.date} ${person.name}`).toBeGreaterThan(0);
    }
    const summary = reply.structured!.summary as { turnovers: number; allNamed: number; met: number; missed: number; open: number; minutesByPerson: Record<string, number> };
    expect(summary).toMatchObject({ turnovers: CHECKOUTS.length, allNamed: CHECKOUTS.length, open: 0, met: CHECKOUTS.length - 2, missed: 2 });
    expect(Object.keys(summary.minutesByPerson).sort()).toEqual(["Dana Reyes", "Lee Park", "Sam Ortiz"]);
  });

  it("flags the two turnovers that missed the standard, with what each missed", async () => {
    const checks = (await p.tool("turnover_checks", { from: "2026-12-01", to: "2027-02-28" })).structured!.turnovers as Check[];
    const missed = checks.filter((check) => check.status === "missed").map((check) => [check.date, check.results.filter((rule) => !rule.ok).map((rule) => rule.rule)]);
    expect(missed).toEqual([
      // Late in and out at the usual time, so also short of the 90 minutes on site.
      [LATE, ["arrived", "time-on-site"]],
      [ONE_PHOTO, ["done-with-photos"]],
    ]);
  });

  it("opened the door on crew codes only during turnovers", () => {
    expect(presses.every((press) => press.opened)).toBe(true);
    expect(presses).toHaveLength(CHECKOUTS.reduce((sum, _day, index) => sum + ROTA[index % ROTA.length]!.length, 0) + 1);
  });

  it("puts the manager's and crew's time in the manager's own log, never the owner's", async () => {
    let rows = 0;
    for (const month of ["2026-12", "2027-01", "2027-02"]) {
      const logs = (await p.tool("review_hours", { month })).structured!.logs as { name: string; rows: { participant: string; kind?: string; task: string; activityCode?: string; code?: string; hours: number }[] }[];
      const manager = logs.find((log) => log.name === "Dana Reyes (house manager)" && log.rows.some((row) => row.task.startsWith("Turnover cleaning")));
      expect(manager, month).toBeDefined();
      expect(new Set(manager!.rows.map((row) => row.participant))).toEqual(new Set(["Dana Reyes", "Lee Park", "Sam Ortiz"]));
      expect(manager!.rows.every((row) => row.hours > 0)).toBe(true);
      rows += manager!.rows.length;
      const owner = logs.find((log) => log.rows.some((row) => /Turnover cleaning/.test(row.task) && row.participant === "Lee Park") && log.name !== "Dana Reyes (house manager)");
      expect(owner).toBeUndefined();
    }
    expect(rows).toBe(presses.length - 1);
  });

  it("tells the host about the cold empty house once, and logs the neighbour's urgent visit", async () => {
    const cold = w.hostNews.filter((news) => news.text.startsWith("The Hall thermostat reads"));
    expect(cold.map((news) => news.text)).toEqual(["The Hall thermostat reads 3.5°C (38°F), under its 4°C (39°F) limit, and nobody is staying at the house. Want to send Dana Reyes, your manager, or someone else local in? Tell me who and their mobile: they get their own door code for the next 2 hours, and the visit is logged."]);
    const urgent = (await p.tool("list_urgent_visits")).structured!.urgent as { who: string; entries: { at: string; minutes?: number }[] }[];
    expect(urgent).toEqual([expect.objectContaining({ who: "Pat Kim", entries: [expect.objectContaining({ at: at(GAP_DAY, "07:40"), minutes: 35 })] })]);
    const month = GAP_DAY.slice(0, 7);
    const logs = (await p.tool("review_hours", { month })).structured!.logs as { name: string; rows: { task: string; hours: number }[] }[];
    expect(logs.find((log) => log.name === "Pat Kim")?.rows).toEqual([expect.objectContaining({ task: "Urgent visit: Hall thermostat too cold", hours: 0.58 })]);
  });

  it("never prints a code", () => {
    const page = w.timeline.map((entry) => w.redact(entry.text)).join("\n");
    for (const door of [DOOR]) for (const code of p.codesOn(door)) expect(page).not.toContain(code.code);
  });
});
