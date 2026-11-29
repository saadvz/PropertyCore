import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveDeskFor, resetLiveDesks, setCleanerAlertFetch, setCleanerCalendarFetch, type LiveDesk, type ToolReply } from "../src/cleaner-core/liveDesk";
import { setCleanerGroupFetch, setCleanerTwilioClient } from "../src/cleaner-core/liveSms";
import { setLockAdapter } from "../src/locks/registry";
import { fakeConversations } from "./fakeConversations";
import { cleanupDesks } from "./cleanerDeskHarness";
import { ADDRESS, BUSINESS, CALENDAR_URL, CLEANER, CLEANER_LINE, DOOR_CODE, HOST, TEST_PIN_KEY, fakeSms } from "./wiringProof";

/**
 * confirm_times with two cleanings checking out the same day (saadvz/PropertyCore#323): the times go
 * to the new cleaning, not the earlier one whose door code went out, and the reply says which.
 */

const ZONE = "America/New_York";
const PIN_KEY = Buffer.from(TEST_PIN_KEY, "base64");
const ROUTINE = { url: "https://routine.example/hook", token: "k-test-routine-key" };

const roots: string[] = [];
beforeEach(() => setCleanerAlertFetch(async () => ({ status: 200 })));
afterEach(() => {
  setLockAdapter(undefined);
  cleanupDesks();
  setCleanerTwilioClient(undefined);
  setCleanerGroupFetch(undefined);
  setCleanerCalendarFetch(undefined);
  setCleanerAlertFetch(undefined);
  resetLiveDesks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Intl may put a narrow no-break space before AM or PM. */
function plain(text: string): string {
  return text.replace(/ /g, " ");
}

function ok(reply: ToolReply): Record<string, unknown> {
  if (!reply.ok) throw new Error(reply.error);
  return reply.result;
}

async function deskWith(groupChat: "1" | "0", people: Record<string, unknown>, calendar: { ics: string }) {
  const root = mkdtempSync(join(tmpdir(), "cleaner-same-day-"));
  roots.push(root);
  let at = new Date("2026-10-14T15:00:00.000Z");
  const sms = fakeSms();
  const groups = fakeConversations();
  setCleanerTwilioClient(sms);
  setCleanerGroupFetch(groups.impl);
  setCleanerCalendarFetch(async (url) => ({
    status: url === CALENDAR_URL ? 200 : 404,
    url,
    async text() {
      return url === CALENDAR_URL ? calendar.ics : "";
    },
  }));
  const env: NodeJS.ProcessEnv = {
    CLEANER_CORE_ENABLED: "1",
    CLEANER_CORE_LIVE_SMS: "1",
    CLEANER_CORE_GROUP_CHAT: groupChat,
    CLEANER_CORE_SMS_ALLOWLIST: `${HOST},${CLEANER}`,
    CLEANER_CORE_TWILIO_ACCOUNT_SID: "ACfake",
    CLEANER_CORE_TWILIO_AUTH_TOKEN: "token",
    CLEANER_CORE_TWILIO_PHONE_NUMBER: CLEANER_LINE,
    PUBLIC_BASE_URL: "https://cleaner.example",
    CLEANER_CORE_ROUTINE_URL: ROUTINE.url,
    CLEANER_CORE_ROUTINE_KEY: ROUTINE.token,
  };
  const desk: LiveDesk = liveDeskFor(root, () => env, () => at);
  ok(await desk.getState("cleaners", true));
  ok(await desk.saveProperty({ business: BUSINESS, nickname: "Lake House", address: ADDRESS, timeZone: ZONE, checkoutTime: "10:30", checkInTime: "15:00" }));
  ok(await desk.saveSources({ calendars: [{ name: "Airbnb", url: CALENDAR_URL }] }));
  ok(await desk.savePeople({ host: HOST, cleaner: CLEANER, cleanerName: "Ana", ...people }));
  ok(await desk.saveDoorCode({ code: DOOR_CODE }, PIN_KEY));
  ok(await desk.savePreferences({}));
  ok(await desk.saveAlertRoutine(ROUTINE, () => undefined));
  ok(await desk.activate());
  const checkAt = async (iso: string) => {
    at = new Date(iso);
    const result = ok(await desk.checkNow());
    return { ...result, alerts: ((result.alerts as string[] | undefined) ?? []).map(plain) };
  };
  const turns = async () => (ok(await desk.getTurns()).turns as { checkoutDate: string; checkoutTime: string | null; nextCheckInTime: string | null; status: string; setAside?: boolean }[]);
  const toCleaner = () => [...sms.sent.filter((item) => item.to === CLEANER).map((item) => item.body), ...groups.posts.filter((post) => post.to.includes(CLEANER)).map((post) => post.body)];
  const fromCleaner = async (id: string, text: string) => desk.inbound({ id, from: CLEANER, text });
  const offers = () => toCleaner().filter((body) => /reply YES to schedule it/i.test(body));
  return { desk, checkAt, turns, toCleaner, fromCleaner, offers };
}

function stay(uid: string, start: string, end: string): string {
  return ["BEGIN:VEVENT", `UID:${uid}`, `DTSTART;VALUE=DATE:${start}`, `DTEND;VALUE=DATE:${end}`, "SUMMARY:Guest", "END:VEVENT"].join("\n");
}

function feed(...stays: string[]): string {
  return ["BEGIN:VCALENDAR", ...stays, "END:VCALENDAR", ""].join("\n");
}

describe("Cleaner Core: confirm_times with two cleanings on one checkout day (#323)", () => {
  it("times the new cleaning and tells the host which one got the times", async () => {
    const calendar = { ics: feed(stay("stay-first", "20261015", "20261018")) };
    const { desk, checkAt, turns, fromCleaner, offers } = await deskWith("1", {}, calendar);
    ok(await desk.confirmTimes({ checkout: "11:00", checkIn: "16:00" }));
    await fromCleaner("opt-in", "YES");
    expect(offers()).toHaveLength(1);
    await fromCleaner("take-1", "YES");
    await checkAt("2026-10-18T15:30:00.000Z");
    ok(await desk.markGuestsLeft({ confirmed: true }, PIN_KEY));
    expect((await turns()).map((turn) => turn.status)).toEqual(["cleared"]);

    // A new stay checking out the same day comes in, and the first one leaves the calendar.
    calendar.ics = feed(stay("stay-second", "20261016", "20261018"));
    await checkAt("2026-10-18T16:00:00.000Z");
    const saved = ok(await desk.confirmTimes({ checkout: "12:00", checkIn: "17:00" }));
    const next = plain(saved.next as string);
    expect(next).toContain("Two cleanings check out Sunday, Oct 18. These times went to the stay that checked in Friday, Oct 16.");
    expect(next).toContain(`The other one's door code already went out and the cleaner never texted DONE, so it's set aside: the next "guests have left", START and DONE are for this one.`);
    expect(next).toContain("I sent the cleaner the cleaning offer.");
    expect(next).not.toContain(DOOR_CODE);
    expect(offers()).toHaveLength(2);

    const after = await turns();
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(expect.objectContaining({ status: "cleared", setAside: true, checkoutTime: expect.stringMatching(/11:00/) }));
    expect(after[1]).toEqual(expect.objectContaining({ status: "offered", checkoutTime: expect.stringMatching(/12:00/) }));
    expect(after[1]?.setAside).toBeUndefined();
  });

  it("says there's nothing to time when the only cleaning's code already went out", async () => {
    const calendar = { ics: feed(stay("stay-first", "20261015", "20261018")) };
    const { desk, checkAt, turns, fromCleaner, toCleaner } = await deskWith("1", {}, calendar);
    ok(await desk.confirmTimes({ checkout: "11:00", checkIn: "16:00" }));
    await fromCleaner("opt-in", "YES");
    await fromCleaner("take-1", "YES");
    await checkAt("2026-10-18T15:30:00.000Z");
    ok(await desk.markGuestsLeft({ confirmed: true }, PIN_KEY));
    const texts = toCleaner().length;
    const refused = await desk.confirmTimes({ checkout: "12:00", checkIn: "17:00" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toBe("There's no cleaning waiting for times. A cleaning whose door code already went out keeps its times.");
    expect(toCleaner()).toHaveLength(texts);
    expect((await turns())[0]?.checkoutTime).toMatch(/11:00/);
  });
});
