import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setCleanerPhotoFetch } from "../src/cleaner-core/photos";
import { fixerDeskFor, resetFixerDesks, type FixerDeps, type FixerReply } from "../src/fixer-core/desk";
import type { CrewDay } from "../src/fixer-core/crewAttendance";
import { readFixer } from "../src/fixer-core/store";
import { FIXER_VISIT_PREFIX, handleVisitRequest } from "../src/fixer-core/visitPage";
import { setCalendarFetch } from "../src/hub/calendarFetch";
import { hubFor, resetHubs } from "../src/hub/hub";
import { peopleFor, resetPeople } from "../src/hub/people";
import { FakeLockAdapter } from "../src/locks/fake";
import { setLockAdapter } from "../src/locks/registry";
import { emptyLocks, storedDevice } from "../src/locks/settings";
import { visitLogFor } from "../src/visits/store";
import { deskFeatures } from "./featureEnv";

/**
 * Each crew day (#243), simulated: three workdays (Mon 16 to Wed 18 Nov, 8 AM to 5 PM New York) on a stepped clock,
 * a made-up calendar, a fake lock and fake texts to 555 numbers. Lock events are written to the visit log the way the
 * lock partner's webhook writes them. No code is printed by any assertion.
 */

const NOW = new Date("2026-11-08T15:00:00.000Z");
const PROPERTY = { nickname: "Scratch Lane", address: "12 Scratch Lane, Teaneck, NJ 07666", timeZone: "America/New_York" };
const SAVED = ["7", "3", "0", "6"].join("");
const HOST = "+15555550100";
const JOE = "+15555550142";
const PROPERTY_ID = "prop_scratch";
const BASE = "https://fixer.example.com";
const CREW = { firstDay: "2026-11-16", lastDay: "2026-11-18", workdays: ["MON", "TUE", "WED"] as ("MON" | "TUE" | "WED")[], start: "08:00", end: "17:00" };
const SPAN = { from: "2026-11-16T13:00:00.000Z", until: "2026-11-18T22:00:00.000Z" };
/** A small well-formed JPEG: an APP0, a table, a scan and the end. Made up. */
const seg = (marker: number, payload: Buffer) => Buffer.concat([Buffer.from([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]), payload]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")), seg(0xdb, Buffer.alloc(65, 1)), seg(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])), Buffer.from([0x12, 0x34]), Buffer.from([0xff, 0xd9])]);
const media = (n: number) => Array.from({ length: n }, (_, i) => ({ url: `https://api.twilio.com/2010-04-01/Accounts/AC${"a".repeat(32)}/Messages/MM${"b".repeat(32)}/Media/ME${String(i).padStart(32, "c")}`, contentType: "image/jpeg" }));

const dirs: string[] = [];
afterEach(() => {
  setCalendarFetch(undefined);
  setLockAdapter(undefined);
  setCleanerPhotoFetch(undefined);
  resetFixerDesks();
  resetHubs();
  resetPeople();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const codeOf = (reply: FixerReply): string | undefined => (reply.structured?.confirmation as { code: string } | undefined)?.code;

async function approved(call: (confirmation?: string) => Promise<FixerReply>): Promise<FixerReply> {
  const first = await call();
  const code = codeOf(first);
  return code ? call(code) : first;
}

async function setup(options: { visits?: boolean; email?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "fixer-crewdays-"));
  const account = mkdtempSync(join(tmpdir(), "fixer-crewdays-acct-"));
  dirs.push(root, account);
  let clock = new Date(NOW);
  const env: NodeJS.ProcessEnv = {
    CLEANER_CORE_PIN_KEY: randomBytes(32).toString("base64"),
    CLEANER_CORE_TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
    CLEANER_CORE_TWILIO_AUTH_TOKEN: "made-up",
    ...(options.visits === false ? deskFeatures("locks") : deskFeatures("locks", "visits")),
  };
  const now = () => clock;
  const hub = hubFor(root, { now });
  hub.saveProperty(PROPERTY);
  hub.setCalendars({ calendars: [{ name: "Airbnb", url: "https://calendar.example/lane.ics" }], done: true });
  hub.doorAccess(() => env).save(SAVED, undefined, undefined);
  const fake = new FakeLockAdapter();
  setLockAdapter(fake);
  const front = fake.addDevice("acct-1", { id: "dev-front", name: "Front door" });
  hub.doorAccess(() => env).saveLocks({ ...emptyLocks(), customerKey: "acct-1", devices: [storedDevice(front)], doors: [front.id], activeAt: NOW.toISOString(), release: { cleaners: "ask", pros: "automatic" } });
  const people = () => peopleFor(account, { now });
  people().savePropertyPeople(PROPERTY_ID, HOST, []);
  const sent: { to: string; body: string }[] = [];
  const deps: FixerDeps = {
    now,
    env: () => env,
    propertyId: PROPERTY_ID,
    people,
    publicBase: () => BASE,
    photoKey: () => randomBytes(32),
    textsAllowed: async () => true,
    send: async (to, body) => {
      sent.push({ to, body });
      return true;
    },
    notifyHost: async () => undefined,
  };
  setCleanerPhotoFetch(async () => new Response(JPEG, { status: 200, headers: { "content-type": "image/jpeg" } }));
  const desk = () => fixerDeskFor(root, deps);
  await desk().savePro({ name: "Joe's Builders", trades: ["handyman"], reach: options.email ? { email: "joe@builders.example" } : { phone: JOE }, prefersText: !options.email, preferredFor: [{ trade: "handyman", rank: 1 }] });
  await desk().saveSettings({ prosDone: true });
  await desk().saveSettings({ upkeepDone: true });
  expect((await desk().activate()).isError).toBe(false);
  if (!options.email) people().optIn(JOE, PROPERTY_ID);
  setCalendarFetch(async (url) => ({ status: 200, url, async text() { return "BEGIN:VCALENDAR\r\nEND:VCALENDAR"; } }));
  await desk().openJob({ trade: "handyman", what: "Redo the deck", urgency: "flexible", source: "host" });
  await desk().checkFixes({});
  const job = () => readFixer(root).jobs.at(-1)!;
  expect((await approved((confirmation) => desk().saveCrewSchedule({ jobId: job().id, ...CREW, ...(confirmation ? { confirmation } : {}) }))).isError).toBe(false);
  const pro = readFixer(root).pros[0]!;
  const token = (await desk().contactPro({ jobId: job().id, to: pro.id, how: options.email ? "email" : "call" })).structured!.contactToken as string;
  expect((await desk().recordContact({ contactToken: token, outcome: "booked", ...SPAN, estimateCents: 400000 })).isError).toBe(false);
  const booked = await approved((confirmation) => desk().approveBooking({ jobId: job().id, access: options.email ? "host" : "code", confirmedVia: "call", ...(confirmation ? { confirmation } : {}) }));
  expect(booked.structured, booked.text).toMatchObject({ booked: true });
  const log = visitLogFor(root);
  let n = 0;
  /** A lock event as the lock partner's webhook writes it: the crew's own code, or a lock from outside. */
  const door = (at: string, action: "unlock" | "lock") => {
    const name = fake.liveCodes("dev-front").find((code) => !code.backup)?.name;
    log.append({ type: "lock", id: `lock-${++n}`, at, device: "Front door", action, side: "outside", ...(action === "unlock" && name ? { codeName: name } : {}) });
  };
  const at = async (iso: string) => {
    clock = new Date(iso);
    await desk().tick();
  };
  const text = (iso: string, body: string, photos = 0) => {
    clock = new Date(iso);
    return desk().proInbound({ id: `in-${iso}`, from: JOE, text: body, ...(photos > 0 ? { media: media(photos) } : {}) });
  };
  const news = (kind: string) => job().news.filter((item) => item.kind === kind).map((item) => item.text);
  const days = async () => ((await desk().crewDays({ jobId: job().id })).structured!.days as CrewDay[]).map((day) => [day.day, day.status, day.photos, Boolean(day.done)]);
  return { root, desk, job, sent, door, at, text, news, days, clock: (iso: string) => (clock = new Date(iso)) };
}

describe("a crew's three workdays, simulated", () => {
  it("keeps the job booked through each day's DONE, tags each day's photos, and tells the host how each day went", async () => {
    const w = await setup();

    // Day 1, Monday: the code text goes at 8 AM and asks for DONE and photos at the end of each workday.
    await w.at("2026-11-16T13:00:00.000Z");
    expect(w.sent.map((item) => item.to)).toEqual([JOE]);
    expect(w.sent[0]!.body.endsWith("Reply DONE with photos at the end of each workday.")).toBe(true);
    w.sent.splice(0);
    w.door("2026-11-16T13:05:00.000Z", "unlock");
    await w.text("2026-11-16T21:30:00.000Z", "", 3);
    await w.text("2026-11-16T21:45:00.000Z", "DONE");
    w.door("2026-11-16T21:50:00.000Z", "lock");
    expect(w.job().state).toBe("in-progress");
    expect(w.job().done).toBeUndefined();
    expect(w.job().crewDays).toEqual([{ day: "2026-11-16", at: "2026-11-16T21:45:00.000Z", by: "pro-text" }]);
    expect(w.job().photos.map((photo) => photo.day)).toEqual(["2026-11-16", "2026-11-16", "2026-11-16"]);
    expect(w.sent).toEqual([{ to: JOE, body: "Thanks, today is marked done. See you Tue, Nov 17." }]);
    // A second DONE the same evening changes nothing.
    await w.text("2026-11-16T21:55:00.000Z", "done");
    expect(w.job().crewDays).toHaveLength(1);
    // The day's note waits for an hour after the window, then comes once.
    await w.at("2026-11-16T22:30:00.000Z");
    expect(w.news("crew-day:2026-11-16")).toEqual([]);
    await w.at("2026-11-16T23:00:00.000Z");
    await w.at("2026-11-16T23:30:00.000Z");
    expect(w.news("crew-day:2026-11-16")).toEqual(["Joe's Builders's crew on Mon, Nov 16: in at 8:05 AM, out at 4:50 PM, 3 photos."]);

    // Day 2, Tuesday: they come in and lock up, but send no DONE and no photos.
    await w.at("2026-11-17T13:00:00.000Z");
    w.door("2026-11-17T13:10:00.000Z", "unlock");
    w.door("2026-11-17T21:00:00.000Z", "lock");
    await w.at("2026-11-17T23:05:00.000Z");
    expect(w.news("crew-day:2026-11-17")).toEqual(["Joe's Builders's crew on Tue, Nov 17: in at 8:10 AM, out at 4 PM, no end-of-day photos."]);

    // Day 3, Wednesday: no one comes. The late note at 8:30, then the day's note.
    await w.at("2026-11-18T13:35:00.000Z");
    expect(w.news("crew-no-arrival:2026-11-18")).toHaveLength(1);
    await w.at("2026-11-18T23:05:00.000Z");
    expect(w.news("crew-day:2026-11-18")).toEqual(["No one from Joe's Builders's crew came in on Wed, Nov 18."]);

    expect(await w.days()).toEqual([
      ["2026-11-16", "came", 3, true],
      ["2026-11-17", "came", 0, false],
      ["2026-11-18", "no-show", 0, false],
    ]);
    const rows = (await w.desk().crewDays({ jobId: w.job().id })).structured!.days as CrewDay[];
    expect(rows[0]).toMatchObject({ in: { at: "2026-11-16T13:05:00.000Z", by: "lock" }, out: { at: "2026-11-16T21:50:00.000Z" }, minutes: 525 });
    // get_fixer_state shows the same rows under the open job.
    const state = (await w.desk().state()).structured!.summary as { openJobs: { crewDays?: CrewDay[] }[] };
    expect(state.openJobs[0]!.crewDays).toEqual(rows);
    // Nothing from the end-of-day pass ever goes to the crew.
    expect(w.sent.filter((item) => item.to === JOE && /crew|photos/i.test(item.body) && !item.body.startsWith("Thanks"))).toEqual([]);
  });

  it("finishes the job with the last workday's DONE, and that day's note still comes", async () => {
    const w = await setup();
    await w.at("2026-11-18T13:00:00.000Z");
    w.door("2026-11-18T13:02:00.000Z", "unlock");
    await w.text("2026-11-18T21:00:00.000Z", "DONE", 2);
    expect(w.job().state).toBe("done");
    expect(w.job().crewDays).toEqual([{ day: "2026-11-18", at: "2026-11-18T21:00:00.000Z", by: "pro-text" }]);
    await w.at("2026-11-18T23:05:00.000Z");
    expect(w.news("crew-day:2026-11-18")).toEqual(["Joe's Builders's crew on Wed, Nov 18: in at 8:02 AM, out at 4 PM, 2 photos."]);
    // Monday's and Tuesday's windows ended more than a day before this first clock pass, so they bring no note.
    expect(w.news("crew-day:2026-11-16")).toEqual([]);
  });

  it("keeps 10 photos per workday, and a new day has room again", async () => {
    const w = await setup();
    await w.at("2026-11-16T14:00:00.000Z");
    await w.text("2026-11-16T15:00:00.000Z", "", 10);
    await w.text("2026-11-16T15:05:00.000Z", "", 2);
    expect(w.job().photos.filter((photo) => photo.day === "2026-11-16")).toHaveLength(10);
    await w.text("2026-11-17T15:00:00.000Z", "", 4);
    expect(w.job().photos.filter((photo) => photo.day === "2026-11-17")).toHaveLength(4);
    expect(new Set(w.job().photos.map((photo) => photo.id)).size).toBe(14);
  });

  it("without the visit records switch, sends no day notes, and crew_days still shows DONE and photos", async () => {
    const w = await setup({ visits: false });
    await w.at("2026-11-16T13:00:00.000Z");
    await w.text("2026-11-16T21:30:00.000Z", "", 1);
    await w.text("2026-11-16T21:45:00.000Z", "DONE");
    await w.at("2026-11-16T23:05:00.000Z");
    expect(w.news("crew-day:2026-11-16")).toEqual([]);
    const reply = await w.desk().crewDays({ jobId: w.job().id });
    expect(reply.structured!.note).toBe("Visit records are off for this account, so who came in and left isn't shown. DONE and photos are.");
    expect(await w.days()).toEqual([
      ["2026-11-16", "came", 1, true],
      ["2026-11-17", "ahead", 0, false],
      ["2026-11-18", "ahead", 0, false],
    ]);
  });

  it("refuses crew_days for a job with no crew", async () => {
    const w = await setup();
    await w.desk().openJob({ trade: "handyman", what: "Fix a hinge", urgency: "flexible", source: "host" });
    expect((await w.desk().crewDays({ jobId: w.job().id })).text).toBe("That job has no crew schedule, so it has no workdays.");
  });
});

describe("a crew's day on the visit page", () => {
  it("takes today's photos and DONE for the day, and the last day's DONE finishes the job", async () => {
    const w = await setup({ email: true });
    const link = await w.desk().visitLink({ jobId: w.job().id });
    expect(link.isError).toBe(false);
    const token = (link.structured!.url as string).slice(`${BASE}${FIXER_VISIT_PREFIX}`.length);
    const call = (sub: string, body: Buffer | string, contentType: string) => handleVisitRequest(w.desk(), { method: "POST", sub, token, contentType, body: Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8") });

    w.clock("2026-11-16T20:00:00.000Z");
    expect((await call("photo", JPEG, "image/jpeg")).status).toBe(200);
    const day1 = await call("done", "{}", "application/json");
    expect(day1.status).toBe(200);
    expect(JSON.parse(day1.body.toString()).message).toBe("Thanks, today is marked done. See you Tue, Nov 17.");
    expect(w.job().state).not.toBe("done");
    expect(w.job().crewDays?.map((d) => [d.day, d.by])).toEqual([["2026-11-16", "pro-page"]]);
    expect(w.desk().visitByToken(token)).toMatchObject({ photos: 1, crewDay: "2026-11-16" });

    // Tuesday's page starts with no photos for the day.
    w.clock("2026-11-17T14:00:00.000Z");
    expect(w.desk().visitByToken(token)).toMatchObject({ photos: 0, crewDay: "2026-11-17" });

    w.clock("2026-11-18T21:00:00.000Z");
    const last = await call("done", "{}", "application/json");
    expect(JSON.parse(last.body.toString()).message).toBe("Thanks. The host is told the job is done.");
    expect(w.job().state).toBe("done");
    // The page's DONE is on each day's own visit record.
    const visits = visitLogFor(w.root).read().filter((event) => event.type === "visit-page").map((event) => (event as { visit: string }).visit);
    expect(visits).toEqual([`crew:${w.job().id}:2026-11-16`, `crew:${w.job().id}:2026-11-18`]);
  });
});
