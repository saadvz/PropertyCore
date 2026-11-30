import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeCameras } from "../src/cameras/accounts";
import { CameraDesk } from "../src/cameras/desk";
import { sharedCameraLog } from "../src/cameras/sharedLog";
import { fixerDeskFor, resetFixerDesks, type FixerDeps, type FixerReply } from "../src/fixer-core/desk";
import { readInvoiceLines } from "../src/fixer-core/invoices";
import { readFixer, type Job } from "../src/fixer-core/store";
import { needsTick } from "../src/hosted/fixer";
import { setCalendarFetch } from "../src/hub/calendarFetch";
import { hubFor, resetHubs } from "../src/hub/hub";
import { peopleFor, resetPeople } from "../src/hub/people";
import { FakeLockAdapter } from "../src/locks/fake";
import { setLockAdapter } from "../src/locks/registry";
import { emptyLocks, storedDevice } from "../src/locks/settings";
import { ACCOUNT_FEATURES, featureState, type Feature } from "../src/features/features";
import { buildVisits, type VisitRecord } from "../src/visits/derive";
import { repairVisit, type VisitEvent } from "../src/visits/events";
import { resetVisitLogCache, visitLogFor } from "../src/visits/store";
import { deskFeatures, FAKE_RING_CREDENTIALS } from "./featureEnv";

/**
 * Outdoor visits and invoice checks (#239): a routine vendor who works outside with no door code, each visit checked
 * on the property's outdoor cameras, nobody seen told to the host at the end of the day, and each vendor invoice
 * matched to those visits before the host pays. Eight weeks of lawn care are run on a stepped clock with a made-up
 * calendar, fake camera lines and counts, the fake lock, 555 numbers and a made-up door code no assertion prints.
 */

const NOW = new Date("2026-12-01T15:00:00.000Z");
const PROPERTY = { nickname: "Scratch Lane", address: "12 Scratch Lane, Teaneck, NJ 07666", timeZone: "America/New_York" };
const SAVED = ["7", "3", "0", "6"].join("");
const HOST = "+15555550100";
const LAWN = "+15555550188";
const LAWN_EMAIL = "billing@greenlawn.example.com";
const PROPERTY_ID = "prop_scratch";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CAMERA = { deviceId: "cam-front-1", device: "Front porch" };

const dirs: string[] = [];
afterEach(() => {
  setCalendarFetch(undefined);
  setLockAdapter(undefined);
  resetFixerDesks();
  resetHubs();
  resetPeople();
  resetVisitLogCache();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const codeOf = (reply: FixerReply): string | undefined => (reply.structured?.confirmation as { code: string } | undefined)?.code;
const questionOf = (reply: FixerReply): string => (reply.structured?.confirmation as { question?: string } | undefined)?.question ?? String(reply.structured?.question ?? "");

async function approved(call: (confirmation?: string) => Promise<FixerReply>): Promise<FixerReply> {
  const first = await call();
  const code = codeOf(first);
  return code ? call(code) : first;
}

interface Options {
  features?: Feature[];
  stays?: [string, string][];
  camera?: boolean;
  /** The lawn pro texts on the line and said YES to texts. */
  texts?: boolean;
}

const ALL: Feature[] = ["visits", "locks", "cameras", "outdoor", "invoices"];

async function setup(options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), "outdoor-"));
  const account = mkdtempSync(join(tmpdir(), "outdoor-acct-"));
  dirs.push(root, account);
  let clock = new Date(NOW);
  const features = options.features ?? ALL;
  const env: NodeJS.ProcessEnv = {
    CLEANER_CORE_PIN_KEY: randomBytes(32).toString("base64"),
    CAMERA_TOKEN_KEY: randomBytes(32).toString("base64"),
    ...FAKE_RING_CREDENTIALS,
    ...deskFeatures(...features),
  };
  const now = () => clock;
  const hub = hubFor(root, { now });
  hub.saveProperty(PROPERTY);
  hub.setCalendars({ calendars: [{ name: "Airbnb", url: "https://calendar.example/lane.ics" }], done: true });
  hub.doorAccess(() => env).save(SAVED, undefined, undefined);
  const fake = new FakeLockAdapter();
  setLockAdapter(fake);
  const front = fake.addDevice("acct-1", { id: "dev-front", name: "Front door" });
  hub.doorAccess(() => env).saveLocks({ ...emptyLocks(), customerKey: "acct-1", devices: [storedDevice(front)], doors: [front.id], activeAt: NOW.toISOString(), release: { cleaners: "ask", pros: "ask" }, extend: "ask" });
  if (options.camera !== false) writeCameras(root, { consentAt: NOW.toISOString(), connectedAt: NOW.toISOString(), cameras: [{ deviceId: CAMERA.deviceId, name: CAMERA.device, outdoor: true, pickedAt: NOW.toISOString() }] });
  const people = () => peopleFor(account, { now });
  people().savePropertyPeople(PROPERTY_ID, HOST, []);
  const sent: { to: string; body: string; at: string }[] = [];
  const notes: { id: string; text: string }[] = [];
  const deps: FixerDeps = {
    now,
    env: () => env,
    propertyId: PROPERTY_ID,
    people,
    publicBase: () => "https://fixer.example.com",
    photoKey: () => randomBytes(32),
    textsAllowed: async () => true,
    send: async (to, body) => {
      sent.push({ to, body, at: clock.toISOString() });
      return true;
    },
    notifyHost: async (id, text) => {
      notes.push({ id, text });
    },
  };
  const desk = () => fixerDeskFor(root, deps);
  const texts = options.texts !== false;
  await desk().savePro({ name: "Green Lawn Co", trades: ["lawn"], reach: { phone: LAWN, email: LAWN_EMAIL }, ...(texts ? { prefersText: true } : {}), preferredFor: [{ trade: "lawn", rank: 1 }] });
  await desk().saveSettings({ prosDone: true });
  await desk().saveSettings({ upkeepDone: true });
  expect((await desk().activate()).isError).toBe(false);
  if (texts) people().optIn(LAWN, PROPERTY_ID);
  const ics = ["BEGIN:VCALENDAR", ...(options.stays ?? []).flatMap(([a, b], i) => ["BEGIN:VEVENT", `UID:s${i}`, `DTSTART;VALUE=DATE:${a.replaceAll("-", "")}`, `DTEND;VALUE=DATE:${b.replaceAll("-", "")}`, "SUMMARY:Guest", "END:VEVENT"]), "END:VCALENDAR"].join("\r\n");
  setCalendarFetch(async (url) => ({ status: 200, url, async text() { return ics; } }));
  await desk().checkFixes({});
  const lawnId = () => readFixer(root).pros.find((p) => p.name === "Green Lawn Co")!.id;
  const standing = (over: Record<string, unknown> = {}) => ({ proId: lawnId(), from: "09:00", until: "11:00", access: "outside" as const, usualCents: 6000, ...over });
  const saveLawn = (over: Record<string, unknown> = {}, firstDate = "2026-12-08") =>
    approved((confirmation) => desk().saveUpkeep({ trade: "lawn", what: "Lawn care", schedule: { kind: "every", days: 7 }, leadDays: 2, firstDate, standing: standing(over), ...(confirmation ? { confirmation } : {}) } as never));
  const jobs = (): Job[] => readFixer(root).jobs.filter((job) => job.trade === "lawn");
  const log = () => visitLogFor(root, now);
  const visits = (): VisitRecord[] => buildVisits(log().read(), { timeZone: PROPERTY.timeZone, codeNames: log().codeNames(), now: clock, cameras: true }).visits;
  const visitOf = (job: Job) => visits().find((visit) => visit.id === repairVisit(job.id));
  const news = () => readFixer(root).jobs.flatMap((job) => job.news.map((item) => ({ jobId: job.id, kind: item.kind, text: item.text ?? "" })));
  const toLawn = () => sent.filter((s) => s.to === LAWN).map((s) => s.body);
  let seq = 0;
  /** One camera event, as the adapter stores it, with our count when given. */
  const camera = (at: string | number, opts: { label?: string; people?: number; kind?: "motion" | "online" | "offline" } = {}) => {
    const iso = new Date(at).toISOString();
    const id = `ring-${++seq}`;
    log().append({ type: "camera", id, at: iso, kind: opts.kind ?? "motion", deviceId: CAMERA.deviceId, provider: "ring", device: CAMERA.device, ...(opts.label ? { label: opts.label } : {}) } as VisitEvent);
    if (opts.people !== undefined) log().append({ type: "camera-count", id: `count:${id}:fake-v1`, at: iso, event: id, counter: "fake-v1", people: opts.people, vehicles: 1, animals: 0 } as VisitEvent);
    return id;
  };
  const text = (body: string) => desk().proInbound({ id: `msg-${++seq}`, from: LAWN, text: body });
  return { root, env, desk, people, fake, sent, notes, lawnId, standing, saveLawn, jobs, log, visits, visitOf, news, toLawn, camera, text, at: (iso: string | number) => (clock = new Date(iso)), now: () => clock };
}

type World = Awaited<ReturnType<typeof setup>>;

/** Ticks the desk every `step` from the clock's time to `until`. */
async function runUntil(w: World, until: string | number, step = 2 * HOUR): Promise<void> {
  const end = new Date(until).getTime();
  for (let t = w.now().getTime() + step; t <= end; t += step) {
    w.at(t);
    await w.desk().tick();
  }
  w.at(end);
  await w.desk().tick();
}

const invoiceEmail = (over: { from?: string; subject?: string; body: string; messageId?: string; receivedAt?: string; authentication?: string }) => ({ from: `Green Lawn Co <${LAWN_EMAIL}>`, subject: "Your invoice", receivedAt: "2027-01-01T14:00:00.000Z", ...over });

describe("the outdoor switch", () => {
  it("is off by default and needs Visit records and Cameras on for the same account", () => {
    const creds = { CAMERA_TOKEN_KEY: randomBytes(32).toString("base64"), ...FAKE_RING_CREDENTIALS };
    const account = (...on: Feature[]) => ({ features: Object.fromEntries(on.map((f) => [f, { on: true, changedAt: "", changedBy: "admin" }])) });
    expect(featureState(account(), "outdoor", creds)).toEqual({ on: false, why: "switch-off" });
    expect(featureState(account("outdoor", "cameras"), "outdoor", creds)).toEqual({ on: false, why: "needs-visits" });
    expect(featureState(account("outdoor", "visits"), "outdoor", creds)).toEqual({ on: false, why: "needs-cameras" });
    expect(featureState(account("outdoor", "visits", "cameras"), "outdoor", creds)).toEqual({ on: true });
    expect(featureState(account("invoices"), "invoices", creds)).toEqual({ on: false, why: "needs-visits" });
    expect(featureState(account("invoices", "visits"), "invoices", creds)).toEqual({ on: true });
  });
});

describe("the outdoor standing yes", () => {
  it("takes two calls, names no door code, says the cameras check each visit, and needs no texting vendor", async () => {
    const w = await setup({ texts: false });
    const first = await w.desk().saveUpkeep({ trade: "lawn", what: "Lawn care", schedule: { kind: "every", days: 7 }, leadDays: 2, firstDate: "2026-12-08", standing: w.standing() } as never);
    const question = questionOf(first);
    expect(question).toContain("They work outside and never get a door code.");
    expect(question).toContain("Front porch camera");
    expect(question).toContain("tell you at the end of the day if nobody was seen");
    expect(question).not.toContain("I'll text");
    expect(readFixer(w.root).upkeep).toEqual([]);
    expect((await w.saveLawn()).isError).toBe(false);
    expect(readFixer(w.root).upkeep[0]!.standing).toMatchObject({ access: "outside", from: "09:00", until: "11:00", usualCents: 6000 });
  });

  it("is refused without the outdoor switch, and without a picked outdoor camera", async () => {
    const off = await setup({ features: ["visits", "locks", "cameras"] });
    expect((await off.saveLawn()).text).toContain("Outdoor visits aren't on");
    const blind = await setup({ camera: false });
    expect((await blind.saveLawn()).text).toContain("No outdoor camera is picked");
    expect(readFixer(blind.root).upkeep).toEqual([]);
  });
});

describe("an outdoor visit", () => {
  it("is made by the schedule: confirmed at once, the vendor told the time, never a code on the lock or in a text", async () => {
    const w = await setup();
    await w.saveLawn();
    await runUntil(w, "2026-12-06T13:00:00.000Z");
    const [job] = w.jobs();
    expect(job).toBeDefined();
    expect(job!.booking).toMatchObject({ from: "2026-12-08T14:00:00.000Z", until: "2026-12-08T16:00:00.000Z", access: "outside", estimateCents: 6000 });
    expect(job!.booking!.vendor!.confirmedAt).toBeDefined();
    expect(w.toLawn()).toEqual(["Hi Green, lawn care at 12 Scratch Lane is on Tue, Dec 8, 9 to 11 AM. No door code is needed: the work is outside. If that time doesn't work, reply with another day and time."]);
    await runUntil(w, "2026-12-08T15:00:00.000Z");
    expect(w.fake.liveCodes("dev-front")).toEqual([]);
    expect(w.sent.some((s) => s.body.includes(SAVED))).toBe(false);
    const window = w.log().read().find((e) => e.type === "visit-window");
    expect(window).toMatchObject({ kind: "outdoor", visit: repairVisit(job!.id) });
  });

  it("gets the hosted clock pass with nothing booked yet, so the first visit is made", async () => {
    const w = await setup();
    expect(needsTick(w.root, w.now())).toBe(false);
    await w.saveLawn();
    expect(needsTick(w.root, w.now())).toBe(true);
  });

  it("is made for a vendor who doesn't text, with nothing sent", async () => {
    const w = await setup({ texts: false });
    await w.saveLawn();
    await runUntil(w, "2026-12-07T13:00:00.000Z");
    expect(w.jobs()).toHaveLength(1);
    expect(w.sent).toEqual([]);
  });

  it("counts camera events in its hours, so the check has our own count, and not the next day", async () => {
    const w = await setup();
    await w.saveLawn();
    await runUntil(w, "2026-12-07T13:00:00.000Z");
    const cameras = new CameraDesk(w.root, { log: sharedCameraLog(w.root, w.now), now: w.now, label: "Scratch Lane" });
    expect(cameras.counts("2026-12-08T13:30:00.000Z")).toBe(true);
    expect(cameras.counts("2026-12-08T16:45:00.000Z")).toBe(true);
    expect(cameras.counts("2026-12-09T14:30:00.000Z")).toBe(false);
  });

  it("takes no arrival from the lock: an unnamed code that day is not the lawn crew", async () => {
    const w = await setup();
    await w.saveLawn();
    await runUntil(w, "2026-12-08T14:20:00.000Z");
    w.log().append({ type: "lock", id: "lock-1", at: "2026-12-08T14:10:00.000Z", device: "Front door", action: "unlock", side: "outside" } as VisitEvent);
    const visit = w.visitOf(w.jobs()[0]!)!;
    expect(visit.kind).toBe("outdoor");
    expect(visit.arrival).toBeUndefined();
    expect(visit.lock).toBe(false);
    expect(visit.flags).toEqual([]);
    expect(visit.outdoor?.result).toBe("waiting");
  });
});

/**
 * The acceptance run: eight weeks of weekly lawn care, Tuesdays 9 to 11, on a stepped clock with a made-up calendar
 * whose stay over one Tuesday moves that visit. Each week the fake camera gives a different picture. Two invoices come
 * by email and are matched before the host pays; a spoofed copy, a forward and a stranger change nothing.
 */
describe("eight weeks of lawn care against two invoices (#239 acceptance)", () => {
  it("verifies or flags every week, tells the host at the end of each day nobody was seen, and checks both invoices", async () => {
    const report: string[] = ["# Eight weeks of lawn care, simulated", "", "Stepped clock, 2-hour ticks, 1 Dec 2026 to 2 Feb 2027. Made-up calendar with a stay over Tue 19 Jan. Fake camera, fake texts, 555 numbers.", ""];
    const w = await setup({ stays: [["2027-01-18", "2027-01-20"]] });
    await w.saveLawn();

    /** What the camera sees each week, by minutes after the visit's start, and the vendor's DONE. */
    const weeks: { story: string; camera: (from: number) => void; doneAfter?: number }[] = [
      { story: "two people counted at 9:20 and one at 10:35, DONE at 10:40", camera: (f) => (w.camera(f + 20 * 60_000, { people: 2 }), w.camera(f + 95 * 60_000, { people: 1 })), doneAfter: 100 },
      { story: "Ring's person label at 9:05, no count, no DONE", camera: (f) => w.camera(f + 5 * 60_000, { label: "human" }) },
      { story: "a car only (counted, nobody in it), no DONE", camera: (f) => w.camera(f + 30 * 60_000, { people: 0 }) },
      { story: "two motion events Ring kept no video for, no DONE", camera: (f) => (w.camera(f + 10 * 60_000, { label: "other_motion" }), w.camera(f + 50 * 60_000, { label: "other_motion" })) },
      { story: "camera offline 8:30 to noon, DONE at 10:30", camera: (f) => (w.camera(f - 30 * 60_000, { kind: "offline" }), w.camera(f + 180 * 60_000, { kind: "online" })), doneAfter: 90 },
      { story: "one person counted at 9:15, DONE at 10:45", camera: (f) => w.camera(f + 15 * 60_000, { people: 1 }), doneAfter: 105 },
      { story: "one person counted at 9:25 (visit moved by the stay)", camera: (f) => w.camera(f + 25 * 60_000, { people: 1 }) },
      { story: "Ring's person label at 9:00, DONE at 10:20", camera: (f) => w.camera(f, { label: "human" }), doneAfter: 80 },
    ];
    const played = new Set<string>();
    const end = Date.parse("2027-02-02T05:00:00.000Z");
    let invoiceA: FixerReply | undefined;
    let invoiceB: FixerReply | undefined;
    for (let t = w.now().getTime(); t <= end; t += 2 * HOUR) {
      w.at(t);
      await w.desk().tick();
      // Each new visit gets its week's camera story at its own times, and the vendor's DONE.
      for (const job of w.jobs()) {
        const from = Date.parse(job.booking!.from);
        if (played.has(job.id) || t < from + 3 * HOUR) continue;
        const week = weeks[played.size]!;
        played.add(job.id);
        week.camera(from);
        if (week.doneAfter !== undefined) {
          w.at(from + week.doneAfter * 60_000);
          await w.text("DONE");
          w.at(t);
        }
      }
      // The invoices arrive by email on Jan 1 and Feb 1, 9 AM.
      if (!invoiceA && t >= Date.parse("2027-01-01T14:00:00.000Z")) {
        const dates = w.jobs().slice(0, 4).map((job) => job.booking!.from);
        const day = (iso: string) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: PROPERTY.timeZone }).format(new Date(iso));
        const ymd = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: PROPERTY.timeZone }).format(new Date(iso));
        const body = `Green Lawn Co\nInvoice GL-2041\n\n${dates.map((d) => `${day(d)}  Lawn mowing and edging  $60.00`).join("\n")}\n\nTotal due: $240.00\nThank you!`;
        // A stranger, a forward and a spoofed copy first: none is kept or matched.
        const stranger = await w.desk().saveInvoice({ email: invoiceEmail({ from: "Green Lawn <billing@greenlawn-pay.example.net>", subject: "Invoice GL-2041", body }), reference: "GL-2041", totalCents: 24000, lines: dates.map((d) => ({ date: ymd(d), cents: 6000 })) });
        expect(stranger.structured).toMatchObject({ kept: false, reason: "unknown-sender" });
        const forward = await w.desk().saveInvoice({ email: invoiceEmail({ subject: "Fwd: Invoice GL-2041", body: `---------- Forwarded message ---------\n${body}` }), reference: "GL-2041", totalCents: 24000, lines: dates.map((d) => ({ date: ymd(d), cents: 6000 })) });
        expect(forward.structured).toMatchObject({ kept: false, reason: "forwarded" });
        const spoof = await w.desk().saveInvoice({ email: invoiceEmail({ subject: "Invoice GL-2041", body, authentication: "Authentication-Results: mx.google.com; dmarc=fail (p=REJECT) header.from=greenlawn.example.com; spf=fail smtp.mailfrom=greenlawn.example.com" }), reference: "GL-2041", totalCents: 24000, lines: dates.map((d) => ({ date: ymd(d), cents: 6000 })) });
        expect(spoof.structured).toMatchObject({ kept: false, reason: "failed-sender-check" });
        expect(readInvoiceLines(w.root).filter((line) => line.type === "invoice")).toEqual([]);
        // The agent's reading must match the email: a date it doesn't name is refused.
        const misread = await w.desk().saveInvoice({ email: invoiceEmail({ subject: "Invoice GL-2041", body, messageId: "<20270101.2041@greenlawn.example.com>" }), reference: "GL-2041", totalCents: 24000, lines: [...dates.slice(0, 3).map((d) => ({ date: ymd(d), cents: 6000 })), { date: "2026-12-30", cents: 6000 }] });
        expect(misread.isError).toBe(true);
        invoiceA = await w.desk().saveInvoice({ email: invoiceEmail({ subject: "Invoice GL-2041", body, messageId: "<20270101.2041@greenlawn.example.com>" }), reference: "GL-2041", totalCents: 24000, lines: dates.map((d) => ({ date: ymd(d), cents: 6000 })) });
        const again = await w.desk().saveInvoice({ email: invoiceEmail({ subject: "Invoice GL-2041", body, messageId: "<20270101.2041@greenlawn.example.com>" }), reference: "GL-2041", totalCents: 24000, lines: dates.map((d) => ({ date: ymd(d), cents: 6000 })) });
        expect(again.structured).toMatchObject({ kept: false, reason: "duplicate" });
      }
      if (!invoiceB && t >= Date.parse("2027-02-01T14:00:00.000Z")) {
        const jan = w.jobs().slice(4, 8).map((job) => job.booking!.from);
        const dec29 = w.jobs()[3]!.booking!.from;
        const ymd = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: PROPERTY.timeZone }).format(new Date(iso));
        const lines = [{ date: ymd(dec29), cents: 6000 }, ...jan.map((d, i) => ({ date: ymd(d), cents: i === 2 ? 7500 : 6000 })), { date: "2027-01-19", cents: 6000 }];
        const body = `Invoice GL-2077\n${lines.map((l) => `${l.date}  Lawn care  $${(l.cents / 100).toFixed(2)}`).join("\n")}\nTotal: $${(lines.reduce((s, l) => s + l.cents, 0) / 100).toFixed(2)}`;
        // Message ids are mostly digits: one that differs only in its digits is still a different email.
        invoiceB = await w.desk().saveInvoice({ email: invoiceEmail({ subject: "Invoice GL-2077", body, messageId: "<20270201.2077@greenlawn.example.com>", receivedAt: "2027-02-01T14:00:00.000Z", authentication: "Authentication-Results: mx.google.com; dkim=pass header.d=greenlawn.example.com; spf=pass smtp.mailfrom=greenlawn.example.com; dmarc=pass header.from=greenlawn.example.com" }), reference: "GL-2077", totalCents: lines.reduce((s, l) => s + l.cents, 0), lines });
      }
    }

    expect(invoiceB!.structured).toMatchObject({ kept: true });
    // Eight visits, weekly, the one over the stay moved to the next day that fits.
    const jobs = w.jobs();
    const local = (iso: string) => new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", timeZone: PROPERTY.timeZone }).format(new Date(iso));
    expect(jobs).toHaveLength(9);
    const eight = jobs.slice(0, 8);
    expect(eight.map((job) => job.booking!.from.slice(0, 10))).toEqual(["2026-12-08", "2026-12-15", "2026-12-22", "2026-12-29", "2027-01-05", "2027-01-12", "2027-01-21", "2027-01-28"]);
    for (const job of eight) {
      expect(job.state).toBe("done");
      expect(job.booking!.access).toBe("outside");
    }
    // Never a code: not on the lock, not in a text.
    expect(w.fake.liveCodes("dev-front")).toEqual([]);
    expect(w.sent.some((s) => s.body.includes(SAVED))).toBe(false);
    // One heads-up per visit (the ninth is next week's), and the usual thanks for each DONE.
    expect(w.toLawn().filter((body) => body.startsWith("Hi Green, lawn care"))).toHaveLength(9);
    expect(w.toLawn().filter((body) => body === "Thanks, marked done.")).toHaveLength(4);

    const results = eight.map((job) => w.visitOf(job)!.outdoor!.result);
    expect(results).toEqual(["seen", "seen", "not-seen", "no-video", "camera-off", "seen", "seen", "seen"]);
    for (const job of eight) expect(w.visitOf(job)!.outdoor!.final).toBe(true);
    // About how long the crew was there, as far as the camera saw: first sighting to last.
    expect(w.visitOf(eight[0]!)!.outdoor!.seenMinutes).toBe(75);

    // One end-of-day note for each week nobody was seen, and none for the others.
    const flagged = w.news().filter((n) => n.kind === "outdoor-not-seen");
    expect(flagged.map((n) => n.jobId)).toEqual([eight[2]!.id, eight[3]!.id, eight[4]!.id]);
    expect(flagged[0]!.text).toBe("Lawn care with Green Lawn Co was due Tue, Dec 22, 9 to 11 AM. Nobody was seen on the Front porch camera between 8 AM and 12 PM. No DONE came from Green Lawn Co. A camera can miss someone at the far side of a yard, so check before you pay for this visit.");
    expect(flagged[1]!.text).toBe("Lawn care with Green Lawn Co was due Tue, Dec 29, 9 to 11 AM. Nobody was seen, but the Front porch camera noted motion 2 times then without keeping video, so I can't tell whether they came. No DONE came from Green Lawn Co.");
    expect(flagged[2]!.text).toBe("Lawn care with Green Lawn Co was due Tue, Jan 5, 9 to 11 AM. Nobody was seen, but the Front porch camera was offline for part of that time, so I can't tell whether they came. Green Lawn Co said it was done.");
    // Told at the end of the visit's day, not before.
    for (const job of [eight[2]!, eight[3]!, eight[4]!]) {
      const note = job.news.find((n) => n.kind === "outdoor-not-seen")!;
      expect(Date.parse(note.at)).toBeGreaterThanOrEqual(Date.parse(w.visitOf(job)!.outdoor!.finalAt));
      expect(Date.parse(note.at) - Date.parse(w.visitOf(job)!.outdoor!.finalAt)).toBeLessThan(2 * HOUR + 1);
    }
    // No "ran over" or "no photos" notes for outdoor work.
    expect(w.news().filter((n) => n.kind === "visit-over" || n.kind === "no-photos")).toEqual([]);

    // Invoice A: December. Two weeks check out; one nobody was seen; one the camera can't tell.
    expect(invoiceA!.isError).toBe(false);
    const a = invoiceA!.structured as { invoiceId: string; ready: boolean; lines: { date: string; status: string }[]; tellHost: string };
    expect(a.lines.map((l) => l.status)).toEqual(["verified", "verified", "not-seen", "cant-tell"]);
    expect(a.ready).toBe(false);
    expect(a.tellHost).toBe("Green Lawn Co's invoice GL-2041 is $240 for 4 visits. 2 of 4 check out. Tue, Dec 22: Nobody was seen on the cameras in the visit's hours. A camera can miss someone, so this is weaker than a sighting. Tue, Dec 29: Nobody was seen, but the camera noted motion then without keeping video, so it can't tell.");
    // The host's record that they paid: two calls, and the question names the dates that don't check out.
    const ask = await w.desk().markInvoicePaid({ invoiceId: a.invoiceId });
    expect(questionOf(ask)).toBe("Mark Green Lawn Co's invoice GL-2041 for $240 as paid? 2 of its 4 visits don't check out: Tue, Dec 22, Tue, Dec 29. I only keep your record of it: Fixer Core never pays anyone.");
    expect((await w.desk().markInvoicePaid({ invoiceId: a.invoiceId, confirmation: codeOf(ask)! })).structured).toMatchObject({ paid: true });
    expect(readInvoiceLines(w.root).find((l) => l.type === "paid")).toMatchObject({ invoiceId: a.invoiceId, unverified: ["2026-12-22", "2026-12-29"] });

    // Invoice B: January, with Dec 29 billed again, a date with no visit, and one visit over the usual price.
    const b = invoiceB!.structured as { invoiceId: string; ready: boolean; lines: { date: string; status: string; overCents?: number }[]; tellHost: string };
    expect(b.lines.map((l) => [l.date, l.status])).toEqual([
      ["2026-12-29", "billed-before"],
      ["2027-01-05", "cant-tell"],
      ["2027-01-12", "verified"],
      ["2027-01-21", "verified"],
      ["2027-01-28", "verified"],
      ["2027-01-19", "no-visit"],
    ]);
    expect(b.lines[3]!.overCents).toBe(1500);
    expect(b.ready).toBe(false);
    expect(b.tellHost).toContain("Tue, Dec 29: That visit is already on invoice GL-2041.");
    expect(b.tellHost).toContain("Thu, Jan 21: the visit checks out, but it's billed at $75, $15 over the usual $60.");
    expect(b.tellHost).toContain("Tue, Jan 19: There's no visit by this vendor on that day.");
    // check_fixes lists the unpaid one for the host.
    const fixes = (await w.desk().checkFixes({})).structured as { invoices?: { invoiceId: string; ready: boolean }[] };
    expect(fixes.invoices).toEqual([expect.objectContaining({ invoiceId: b.invoiceId, ready: false })]);
    // The kept emails hold no door code and no long digit run.
    for (const line of readInvoiceLines(w.root)) expect(JSON.stringify(line)).not.toContain(SAVED);

    // The report, for the PR and the issue: written only when asked for.
    report.push("| Week | Visit | Camera story | Check | End-of-day note |", "| --- | --- | --- | --- | --- |");
    eight.forEach((job, i) => {
      const note = job.news.find((n) => n.kind === "outdoor-not-seen");
      report.push(`| ${i + 1} | ${local(job.booking!.from)} | ${weeks[i]!.story} | ${results[i]} | ${note ? note.text : "none"} |`);
    });
    report.push("", "## Invoice GL-2041 (December), by email", "", ...a.lines.map((l) => `- ${l.date}: ${l.status}`), "", `Host is told: ${a.tellHost}`, "", "A stranger's copy, a forward and a copy that failed its sender check were each refused, and nothing was kept or matched.", "");
    report.push("## Invoice GL-2077 (January), by email", "", ...b.lines.map((l) => `- ${l.date}: ${l.status}${l.overCents ? ` (over by $${l.overCents / 100})` : ""}`), "", `Host is told: ${b.tellHost}`, "");
    if (process.env.OUTDOOR_SIM_REPORT) writeFileSync(process.env.OUTDOOR_SIM_REPORT, `${report.join("\n")}\n`);
  }, 120_000);
});

describe("invoices", () => {
  it("aren't taken without the invoice switch", async () => {
    const w = await setup({ features: ["visits", "locks", "cameras", "outdoor"] });
    const reply = await w.desk().saveInvoice({ fromHost: true, proId: w.lawnId(), totalCents: 6000, lines: [{ date: "2026-12-08", cents: 6000 }] });
    expect(reply.isError).toBe(true);
    expect(readInvoiceLines(w.root)).toEqual([]);
  });

  it("take the host's own word, and say a visit still to come can't be checked yet", async () => {
    const w = await setup();
    await w.saveLawn();
    await runUntil(w, "2026-12-08T15:00:00.000Z");
    const reply = await w.desk().saveInvoice({ fromHost: true, proId: w.lawnId(), totalCents: 6000, lines: [{ date: "2026-12-08", cents: 6000 }] });
    const lines = (reply.structured as { lines: { status: string }[] }).lines;
    expect(lines.map((l) => l.status)).toEqual(["waiting"]);
    w.camera("2026-12-08T14:30:00.000Z", { people: 1 });
    const listed = (await w.desk().listInvoices({})).structured as { invoices: { lines: { status: string }[]; ready: boolean }[] };
    expect(listed.invoices[0]!.lines.map((l) => l.status)).toEqual(["verified"]);
    expect(listed.invoices[0]!.ready).toBe(true);
  });

  it("refuse an amount the email doesn't give, and a lines total that doesn't add up isn't ready", async () => {
    const w = await setup();
    await w.saveLawn();
    await runUntil(w, "2026-12-09T15:00:00.000Z");
    w.camera("2026-12-08T14:30:00.000Z", { people: 1 });
    const body = "Invoice GL-1\nDec 8, 2026  Lawn care  $60.00\nTotal: $80.00";
    const wrong = await w.desk().saveInvoice({ email: invoiceEmail({ body, receivedAt: "2026-12-09T14:00:00.000Z" }), totalCents: 8000, lines: [{ date: "2026-12-08", cents: 7000 }] });
    expect(wrong.isError).toBe(true);
    const kept = await w.desk().saveInvoice({ email: invoiceEmail({ body, receivedAt: "2026-12-09T14:00:00.000Z" }), totalCents: 8000, lines: [{ date: "2026-12-08", cents: 6000 }] });
    const view = kept.structured as { ready: boolean; tellHost: string };
    expect(view.ready).toBe(false);
    expect(view.tellHost).toContain("The lines add up to $60, not the $80 total.");
  });

  it("never print the door code: a reference that holds it is refused", async () => {
    const w = await setup();
    const reply = await w.desk().saveInvoice({ fromHost: true, proId: w.lawnId(), reference: `INV-${SAVED}`, totalCents: 6000, lines: [{ date: "2026-12-08", cents: 6000 }] });
    expect(reply.isError).toBe(true);
    expect(reply.text).not.toContain(SAVED);
  });

  it("match an indoor visit by the lock: their own code verifies it, a DONE alone is only their word", async () => {
    const w = await setup();
    // An indoor routine visit for contrast: the lawn pro's code is named, and one unlock is theirs.
    w.env[ACCOUNT_FEATURES] = "visits,locks,cameras,outdoor,invoices";
    await w.saveLawn({ access: "host" });
    await runUntil(w, "2026-12-07T13:00:00.000Z");
    await w.text("YES");
    await runUntil(w, "2026-12-08T14:30:00.000Z");
    await w.text("DONE");
    await runUntil(w, "2026-12-09T15:00:00.000Z");
    const reply = await w.desk().saveInvoice({ fromHost: true, proId: w.lawnId(), totalCents: 6000, lines: [{ date: "2026-12-08", cents: 6000 }] });
    expect((reply.structured as { lines: { status: string }[] }).lines.map((l) => l.status)).toEqual(["own-word"]);
    w.log().nameCode("Green", { role: "pro", proId: w.lawnId() });
    w.log().append({ type: "lock", id: "lock-green", at: "2026-12-08T14:02:00.000Z", device: "Front door", action: "unlock", side: "outside", codeName: "Green" } as VisitEvent);
    const listed = (await w.desk().listInvoices({})).structured as { invoices: { lines: { status: string }[] }[] };
    expect(listed.invoices[0]!.lines.map((l) => l.status)).toEqual(["verified"]);
  });
});

describe("the day's end with cameras off", () => {
  it("says it can't tell, once", async () => {
    const w = await setup();
    await w.saveLawn();
    await runUntil(w, "2026-12-08T13:00:00.000Z");
    w.env[ACCOUNT_FEATURES] = "visits,locks,outdoor,invoices";
    await runUntil(w, "2026-12-09T09:00:00.000Z");
    const notes = w.news().filter((n) => n.kind === "outdoor-not-seen");
    expect(notes.map((n) => n.text)).toEqual(["Lawn care with Green Lawn Co was due Tue, Dec 8, 9 to 11 AM. No camera was being read then, so I can't tell whether they came. No DONE came from Green Lawn Co."]);
    await runUntil(w, "2026-12-10T09:00:00.000Z");
    expect(w.news().filter((n) => n.kind === "outdoor-not-seen")).toHaveLength(1);
    expect(DAY).toBeGreaterThan(0);
  });
});
