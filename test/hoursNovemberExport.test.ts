import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CODES } from "../src/hours-log/codes";
import { hoursDeskFor, type RuleChanges } from "../src/hours-log/desk";
import { buildMonth } from "../src/hours-log/month";
import { RULE_VERSIONS, type OwnerRules } from "../src/hours-log/ownerRules";
import { DEFAULT_COLUMNS, sheetRows } from "../src/hours-log/sheet";
import { recordHostStep } from "../src/hours-log/hostSteps";
import { readRecords } from "../src/hours-log/sources";
import { readHours } from "../src/hours-log/store";
import { handleHoursTool } from "../src/hours-log/tools";
import type { LockEvent } from "../src/visits/events";
import { resetVisitLogCache, VisitLog } from "../src/visits/store";
import { emptyFolder, PROPERTY_ID, TZ, type Fixture } from "./hoursFixture";

/**
 * A rehearsal of the Dec 1 export of November (#238), on a stepped clock: a whole made-up November at one
 * property in New York, with five turnovers, a repair, supply orders, the host's approvals and own visit, and
 * the lock's entries. The clock steps to one minute before the month ends, then one minute after, and the
 * month is reviewed, confirmed, exported and stored exactly as the host's agent will on Dec 1, with no cell
 * changed by hand. Then the owner-row rules change (a made-up version), and the exported month is rebuilt,
 * confirmed again and written over the old export. Made-up names and 555 numbers; no door code anywhere.
 */

let open: Fixture | undefined;
afterEach(() => {
  open?.cleanup();
  open = undefined;
  resetVisitLogCache();
});

/** An instant from New York local time in November 2026: EDT until 2 AM on Nov 1, EST after. */
const ny = (day: number, hhmm: string, month = 11) => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  const offset = month === 11 && (day > 1 || h >= 2) ? 5 : month === 12 ? 5 : 4;
  return new Date(Date.UTC(2026, month - 1, day, h + offset, m)).toISOString();
};

const cleaning = (id: string, checkoutDate: string, startedAt: string, doneAt: string) => ({
  id,
  departingUid: `${id}-uid`,
  arrivingUid: null,
  checkoutDate,
  nextCheckInDate: null,
  sameDay: false,
  version: 1,
  sourceSequence: 1,
  contentHash: "x",
  canceled: false,
  declined: false,
  announced: null,
  started: true,
  done: true,
  startedAt,
  doneAt,
});

const paid = (owedAt: string, paidAt: string) => ({ amountCents: 9000, venmo: "ana-cleans", owedAt, lastShownAt: owedAt, reminders: 0, paidAt, how: "venmo", confirmedBy: "landlord" });

/** The five November turnovers: checkout date, START and DONE in local time. The last runs past midnight into Dec 1. */
const TURNOVERS: [string, string, number, string, number, string][] = [
  ["job_nov1", "2026-11-01", 1, "11:05", 1, "13:35"],
  ["job_nov8", "2026-11-08", 8, "11:10", 8, "13:40"],
  ["job_nov15", "2026-11-15", 15, "11:00", 15, "13:15"],
  ["job_nov22", "2026-11-22", 22, "12:00", 22, "14:30"],
  ["job_nov30", "2026-11-30", 30, "21:30", 1, "00:15"],
];

function november(): Fixture {
  const f = emptyFolder();
  f.write("hub.json", {
    schemaVersion: 1,
    property: { nickname: "Scratch Lane", address: "12 Scratch Lane, Teaneck, NJ 07666", timeZone: TZ, checkoutTime: "11:00", checkInTime: "16:00" },
    calendars: [],
    stays: [
      { checkIn: "2026-10-28", checkout: "2026-11-01", kind: "stay" },
      { checkIn: "2026-11-06", checkout: "2026-11-08", kind: "stay" },
      { checkIn: "2026-11-13", checkout: "2026-11-15", kind: "stay" },
      { checkIn: "2026-11-19", checkout: "2026-11-22", kind: "stay" },
      { checkIn: "2026-11-27", checkout: "2026-11-30", kind: "stay" },
      // Checks in Dec 1 and out in December: not November's.
      { checkIn: "2026-12-01", checkout: "2026-12-04", kind: "stay" },
    ],
  });
  f.write("cleaner-live.json", {
    propertyId: PROPERTY_ID,
    business: "Lane Stays",
    hostName: "Sam",
    host: "+15555550100",
    cleaner: "+15555550111",
    cleanerName: "Ana",
    pay: {
      job_nov1: paid(ny(1, "14:00"), ny(2, "09:30")),
      job_nov8: paid(ny(8, "14:00"), ny(9, "08:45")),
      job_nov15: paid(ny(15, "14:00"), ny(16, "10:15")),
      job_nov22: paid(ny(22, "15:00"), ny(23, "09:00")),
    },
  });
  f.write("cleaner-job/cleaner-core.json", {
    schemaVersion: 1,
    tenantId: PROPERTY_ID,
    jobs: TURNOVERS.map(([id, date, d1, start, d2, done]) => cleaning(id, date, ny(d1, start), d2 === 1 && id === "job_nov30" ? ny(1, done, 12) : ny(d2, done))),
    hostFacts: [
      // 1:30 AM on Nov 1 is the hour that happens twice; this is the first, still EDT, and still November.
      { jobId: "job_nov1", field: "checkout", version: 1, minutes: 660, at: ny(1, "01:30") },
      { jobId: "job_nov8", field: "checkout", version: 1, minutes: 660, at: ny(7, "19:00") },
      // Oct 31, 11:30 PM: October's, not November's.
      { jobId: "job_nov1", field: "checkin", version: 1, minutes: 960, at: "2026-11-01T03:30:00.000Z" },
    ],
    tombstones: [],
    outbox: [],
    inboundIds: [],
    transcript: [],
    optedOut: false,
    injurySent: [],
    blocks: [],
  });
  f.write("fixer.json", {
    settings: { checkInBufferMinutes: 60, cleaningMinutes: 180, askCleaner: true, activatedAt: "2026-09-01T00:00:00.000Z" },
    setup: {},
    pros: [{ id: "pro_drip", name: "Drip Plumbing", trades: ["plumbing"], preferredFor: [], reach: { phone: "+15555550122" }, status: "saved", source: "host", addedAt: "2026-09-01T00:00:00.000Z" }],
    upkeep: [],
    jobs: [
      {
        id: "job_heater",
        trade: "plumbing",
        what: "Water heater is cold",
        source: "cleaner",
        photos: [],
        urgency: "soon",
        state: "done",
        hostGo: { at: ny(9, "08:00") },
        quotePick: { proId: "pro_drip", at: ny(9, "12:00") },
        candidates: [],
        picked: [],
        contacts: [],
        booking: { proId: "pro_drip", from: ny(10, "09:00"), until: ny(10, "11:00"), access: "code", hostYes: { at: ny(9, "12:05") }, fingerprint: "h" },
        done: { at: ny(10, "10:40"), by: "pro-page" },
        cost: { cents: 21000, by: "pro", at: ny(10, "10:40") },
        news: [],
        createdAt: ny(9, "07:30"),
      },
    ],
  });
  f.write("supply.json", {
    settings: { priceJumpPct: 20, bufferDays: 3, activatedAt: "2026-09-01T00:00:00.000Z" },
    setup: {},
    items: [{ id: "itm_towels", name: "Paper towels", qtyPerOrder: 2, preferred: { title: "Example towels", store: "Example Mart", url: "https://shop.example/towels", packSize: "12 rolls", priceCents: 2400, pickedAt: "2026-09-01T00:00:00.000Z" }, storeNote: "", schedule: { kind: "every", days: 21 }, savedAt: "2026-09-01T00:00:00.000Z" }],
    draft: [],
    orders: [
      { id: "ord_nov12", at: ny(12, "18:00"), store: "Example Mart", items: [{ itemId: "itm_towels", product: "preferred", qty: 2, unitCents: 2400 }], totalCents: 4800, chargedCents: 4800, source: "cleaner", approvedBy: "landlord", status: "delivered" },
      { id: "ord_nov19", at: ny(19, "09:00"), store: "Example Mart", items: [{ itemId: "itm_towels", product: "preferred", qty: 2, unitCents: 2400 }], totalCents: 4800, chargedCents: 4800, source: "schedule", approvedBy: "rules", status: "delivered" },
    ],
    carts: [],
    lowReports: [],
  });
  recordHostStep(f.root, { at: ny(5, "20:00"), kind: "rules-save", about: "3" });
  // The lock: connected all month, with code names mapped to people, never a code.
  f.write("visit-codes.json", { codes: { "Ana cleaning": { role: "cleaner" }, "Drip Plumbing": { role: "pro", proId: "pro_drip" }, "Sam standing": { role: "host" }, "Guest stay": { role: "guest" } } });
  const log = new VisitLog(f.root, () => new Date(ny(1, "12:00", 12)));
  log.append({ type: "lock-connection", id: "conn-1", at: "2026-10-01T12:00:00.000Z", connected: true });
  let n = 0;
  const lock = (at: string, action: "unlock" | "lock", codeName?: string): LockEvent => ({ type: "lock", id: `evt-${++n}`, at, device: "Front door", action, side: "outside", ...(codeName ? { codeName } : {}) });
  const events: LockEvent[] = [
    // The cleaner lets herself in a few minutes before each START.
    lock(ny(1, "11:00"), "unlock", "Ana cleaning"),
    lock(ny(8, "11:05"), "unlock", "Ana cleaning"),
    lock(ny(15, "10:55"), "unlock", "Ana cleaning"),
    lock(ny(22, "11:58"), "unlock", "Ana cleaning"),
    lock(ny(30, "21:25"), "unlock", "Ana cleaning"),
    // The plumber.
    lock(ny(10, "08:55"), "unlock", "Drip Plumbing"),
    // The host's own visit on their standing code: in at 10, locked behind them at 12:15.
    lock(ny(18, "10:00"), "unlock", "Sam standing"),
    lock(ny(18, "12:15"), "lock"),
    // Guests come and go: not work, counted and never listed.
    lock(ny(6, "16:20"), "unlock", "Guest stay"),
    lock(ny(13, "17:05"), "unlock", "Guest stay"),
  ];
  for (const event of events) log.append(event);
  return f;
}

/** The host's minutes for every placeholder code, as they'd save them before the review. */
const MINUTES = { codes: DEFAULT_CODES.map((code) => ({ ...code, minutes: 10 })) };

const at = (iso: string) => {
  let now = new Date(iso);
  return { now: () => now, step: (to: string) => (now = new Date(to)) };
};

type Desk = ReturnType<typeof hoursDeskFor>;
const call = async (d: Desk, name: string, args: Record<string, unknown>) => (await handleHoursTool(d, name, args))!;

interface ReviewLog {
  name: string;
  hours: number;
  rows: { date: string; start: string; end: string; task: string; reference: string; participant: string; hours: number; where: string; timing: string }[];
}

describe("rehearsal: the Dec 1 export of November", () => {
  it("can't be confirmed one minute before November ends, and confirms, exports and stores one minute after, with nothing to fix", async () => {
    open = november();
    const clock = at(ny(30, "23:59"));
    const d = hoursDeskFor(open.root, { now: clock.now });
    expect((await call(d, "save_hours_settings", MINUTES)).isError).toBe(false);

    // Nov 30, 11:59 PM in New York.
    const early = await call(d, "review_hours", { month: "2026-11" });
    expect(early.structured!.next).toBe("November 2026 isn't over yet, so it can't be confirmed. Show the host the rows so far if they asked.");
    expect(early.structured!.confirmation).toBeUndefined();
    expect((await call(d, "export_hours", { month: "2026-11" })).text).toContain("The host hasn't confirmed this month yet.");

    // Dec 1, 12:01 AM.
    clock.step(ny(1, "00:01", 12));
    const review = await call(d, "review_hours", { month: "2026-11" });
    expect(review.isError).toBe(false);
    const s = review.structured!;
    // Nothing for the host to fix: every checkout has its cleaning, every door entry is covered, every visit has its entry, every code has minutes.
    expect(s.needs).toEqual([]);
    expect(s.reconcile).toMatchObject({
      checkouts: ["2026-11-01", "2026-11-08", "2026-11-15", "2026-11-22", "2026-11-30"],
      unmatched: [],
      lockEvents: { status: "checked", entries: 9, covered: 7, notWork: 2, uncovered: [], visitsWithoutEntry: [] },
    });
    const logs = s.logs as ReviewLog[];
    expect(logs.map((log) => log.name)).toEqual(["Sam", "Ana", "Drip Plumbing", "Property Core"]);
    const rows = logs.flatMap((log) => log.rows);
    // Every row is November's at the property, and carries the record that proves it.
    expect(rows.every((row) => row.date.startsWith("2026-11-"))).toBe(true);
    expect(rows.every((row) => row.reference.trim().length > 0)).toBe(true);
    // The repeated 1 AM hour on Nov 1: the host's 1:30 AM time is November's; the 11:30 PM Oct 31 one isn't.
    const sam = logs[0]!;
    expect(sam.rows.filter((row) => row.task.includes("2026-11-01 checkout"))).toEqual([expect.objectContaining({ date: "2026-11-01", start: "01:30" })]);
    expect(rows.some((row) => row.date === "2026-10-31")).toBe(false);
    // The host's own visit, measured from the lock.
    expect(sam.rows).toContainEqual(expect.objectContaining({ date: "2026-11-18", start: "10:00", end: "12:15", hours: 2.25, where: "On site", timing: "measured" }));
    // The last cleaning runs past midnight and stays on Nov 30.
    const ana = logs[1]!;
    expect(ana.rows.map((row) => [row.date, row.start, row.end, row.hours])).toEqual([
      ["2026-11-01", "11:05", "13:35", 2.5],
      ["2026-11-08", "11:10", "13:40", 2.5],
      ["2026-11-15", "11:00", "13:15", 2.25],
      ["2026-11-22", "12:00", "14:30", 2.5],
      ["2026-11-30", "21:30", "00:15", 2.75],
    ]);
    expect(ana.hours).toBe(12.5);
    // The plumber's visit runs from the booking's start to the pro marking it done: 9:00 to 10:40.
    expect(logs[2]).toMatchObject({ name: "Drip Plumbing", hours: 1.67 });
    // Property Core's own work is 0 hours: the order its rules placed.
    expect(logs[3]!.hours).toBe(0);
    // The owner's log is only what the host did: 4 pays, 2 cleaning times, 3 repair steps (the pro marked it done
    // and gave the cost), 1 supply approval, 1 house rules save at 10 minutes each, and 2.25 hours on site.
    expect(sam.rows).toHaveLength(12);
    expect(sam.rows.filter((row) => row.timing === "rule").every((row) => row.hours === 0.17)).toBe(true);
    expect(sam.hours).toBe(4.12);

    // The host's yes, then the export, exactly as the agent will run it on Dec 1.
    const code = (s.confirmation as { code: string; question: string }).code;
    expect((s.confirmation as { question: string }).question).toBe(`Confirm the November 2026 hours log: ${rows.length} rows (Sam ${sam.hours} hours, Ana 12.5 hours, Drip Plumbing 1.67 hours, Property Core 0 hours)?`);
    expect((await call(d, "review_hours", { month: "2026-11", confirmation: code })).structured).toMatchObject({ confirmed: true, rows: rows.length });
    const exported = await call(d, "export_hours", { month: "2026-11" });
    expect(exported.isError).toBe(false);
    const tabs = exported.structured!.logs as { name: string; tab: string; rows: string[][] }[];
    expect(tabs.map((tab) => tab.tab)).toEqual(["Sam 2026-11", "Ana 2026-11", "Drip Plumbing 2026-11", "Property Core 2026-11"]);
    // No manual edits: the header is the host's columns, and every row is the review's row, cell for cell.
    const built = buildMonth(readRecords(open.root), "2026-11", readHours(open.root).settings, { kept: readHours(open.root).months["2026-11"]!.ownerFacts! });
    for (const [i, tab] of tabs.entries()) {
      expect(tab.rows[0]).toEqual(DEFAULT_COLUMNS.map((column) => column.header));
      expect(tab.rows).toEqual(sheetRows(built.logs[i]!.rows, DEFAULT_COLUMNS));
      expect(tab.rows.slice(1).every((row) => row.length === DEFAULT_COLUMNS.length && row.every((cell) => typeof cell === "string"))).toBe(true);
    }
    expect((await call(d, "export_hours", { month: "2026-11", stored: true })).structured).toMatchObject({ exported: true });
    expect(readHours(open.root).months["2026-11"]).toMatchObject({ exportedAt: ny(1, "00:01", 12), rulesVersion: RULE_VERSIONS.at(-1)!.version });

    // December goes on: a pay for the last cleaning on Dec 2 is December's, and November still matches.
    clock.step(ny(2, "09:00", 12));
    const live = JSON.parse(readFileSync(join(open.root, "cleaner-live.json"), "utf8")) as { pay: Record<string, unknown> };
    live.pay.job_nov30 = paid(ny(1, "01:00", 12), ny(2, "08:30", 12));
    open.write("cleaner-live.json", live);
    const later = await call(d, "review_hours", { month: "2026-11" });
    expect(later.structured!.confirmed).toMatchObject({ stillMatches: true });
  });

  it("after the export, a change of the owner-row rules rebuilds November, shows what moved, and writes it over the old export", async () => {
    open = november();
    const clock = at(ny(1, "00:01", 12));
    const current = RULE_VERSIONS.at(-1)!;
    const d = hoursDeskFor(open.root, { now: clock.now });
    await call(d, "save_hours_settings", MINUTES);
    const asked = await call(d, "review_hours", { month: "2026-11" });
    await call(d, "review_hours", { month: "2026-11", confirmation: (asked.structured!.confirmation as { code: string }).code });
    await call(d, "export_hours", { month: "2026-11" });
    await call(d, "export_hours", { month: "2026-11", stored: true });

    // A made-up next version: the tax professional's real rules are still to come.
    const next: OwnerRules = { version: current.version + 1, ownerKinds: new Set([...current.ownerKinds].filter((kind) => kind !== "pay-cleaner")), kindsOff: current.kindsOff, what: "Paying the cleaner moved to Property Core's log." };
    clock.step(ny(10, "12:00", 12));
    const after = hoursDeskFor(open.root, { now: clock.now, rules: [...RULE_VERSIONS, next] });
    expect((await call(after, "export_hours", { month: "2026-11" })).isError).toBe(true);
    const review = await call(after, "review_hours", { month: "2026-11" });
    const changes = review.structured!.changes as RuleChanges;
    expect(changes).toMatchObject({ confirmedUnder: current.version, builtUnder: next.version, added: [], removed: [], recordsChanged: false });
    expect(changes.changed.map((row) => [row.date, row.was, row.now])).toEqual(
      ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23"].map((date) => [date, { who: "Sam", end: expect.any(String), hours: 0.17 }, { who: "Property Core", end: expect.any(String), hours: 0 }]),
    );
    expect((review.structured!.needs as string[])[0]).toContain("It's already in the host's spreadsheet, written 2026-12-01: the next export replaces that month there.");
    await call(after, "review_hours", { month: "2026-11", confirmation: (review.structured!.confirmation as { code: string }).code });
    const again = await call(after, "export_hours", { month: "2026-11" });
    expect(again.structured!.replaces).toEqual({ writtenAt: ny(1, "00:01", 12) });
    expect((await call(after, "export_hours", { month: "2026-11", stored: true })).isError).toBe(false);
    expect(readHours(open.root).months["2026-11"]).toMatchObject({ rulesVersion: next.version, writtenBefore: [ny(1, "00:01", 12)], exportedAt: ny(10, "12:00", 12) });
  });
});
