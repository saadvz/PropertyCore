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
 * confirm_times on one-to-one texts with back-to-back stays. Once the cleaner has a cleaning's offer,
 * Cleaner Core asks the host about the next turnover's times. The host's answer is for that next
 * turnover: it used to time the nearer cleaning again (its code hadn't gone out), leave the next one
 * untimed and never offer it, so every second turnover fell through.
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
  const root = mkdtempSync(join(tmpdir(), "cleaner-back-to-back-"));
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

describe("Cleaner Core: confirm_times answers the turnover the host was asked about (one-to-one texts)", () => {
  const calendar = () => ({ ics: feed(stay("stay-a", "20261015", "20261018"), stay("stay-b", "20261018", "20261020"), stay("stay-c", "20261020", "20261022")) });

  it("times and offers the next turnover after the cleaner takes the first, and leaves the first alone", async () => {
    const { desk, checkAt, turns, fromCleaner, offers, toCleaner } = await deskWith("0", { groupChat: "cleaner-only" }, calendar());
    ok(await desk.confirmTimes({ checkout: "11:00", checkIn: "16:00" }));
    await fromCleaner("opt-in", "YES");
    expect(offers()).toHaveLength(1);
    await fromCleaner("take-a", "YES");

    // With the Sunday cleaning taken, the host is asked about Tuesday's (the property has usual times, so the ask offers them).
    const { alerts } = await checkAt("2026-10-14T16:00:00.000Z");
    expect(alerts).toContain("New booking at Lake House: check-in Sunday, Oct 18, checkout Tuesday, Oct 20. Use the usual 10:30 AM checkout and 3:00 PM check-in?");

    const saved = ok(await desk.confirmTimes({ checkout: "10:00", checkIn: "15:00" }));
    expect(plain(saved.next as string)).toContain("I sent the cleaner the cleaning offer.");
    expect(offers()).toHaveLength(2);
    expect(plain(offers()[1]!)).toContain("Tuesday, Oct 20. Checkout 10:00 AM, next guest 3:00 PM.");
    expect(toCleaner().filter((body) => /^Update:/.test(body))).toEqual([]);

    const after = await turns();
    expect(after.map((turn) => [turn.checkoutDate, turn.status])).toEqual([
      ["2026-10-18", "confirmed"],
      ["2026-10-20", "offered"],
      ["2026-10-22", "discovered"],
    ]);
    expect(plain(after[0]!.checkoutTime ?? "")).toBe("11:00 AM");
    expect(plain(after[0]!.nextCheckInTime ?? "")).toBe("4:00 PM");
    expect(plain(after[1]!.checkoutTime ?? "")).toBe("10:00 AM");

    // The cleaner takes Tuesday's, and Thursday's is asked about and timed in turn.
    await fromCleaner("take-b", "YES");
    const later = await checkAt("2026-10-14T17:00:00.000Z");
    expect(later.alerts).toContain("New booking at Lake House: check-in Tuesday, Oct 20, checkout Thursday, Oct 22. Use the usual 10:30 AM checkout and 3:00 PM check-in?");
    ok(await desk.confirmTimes({ checkout: "11:00", checkIn: "16:00" }));
    expect((await turns()).map((turn) => turn.status)).toEqual(["confirmed", "confirmed", "offered"]);
    expect(offers()).toHaveLength(3);
  });

  it("still times the first turnover while its offer waits for the cleaner and nothing else was asked", async () => {
    const { desk, turns, fromCleaner, offers } = await deskWith("0", { groupChat: "cleaner-only" }, calendar());
    ok(await desk.confirmTimes({ checkout: "11:00", checkIn: "16:00" }));
    await fromCleaner("opt-in", "YES");
    expect(offers()).toHaveLength(1);
    ok(await desk.confirmTimes({ checkout: "10:30", checkIn: "16:00" }));
    const after = await turns();
    expect(after.map((turn) => turn.status)).toEqual(["offered", "discovered", "discovered"]);
    expect(plain(after[0]!.checkoutTime ?? "")).toBe("10:30 AM");
  });
});
