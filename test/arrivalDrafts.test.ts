import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ARRIVAL_LEAD_MS, arrivalDraft, CODE_PLACEHOLDER, type ArrivalStay } from "../src/guest-messages/arrival";
import { guestDeskFor, type GuestReply } from "../src/guest-messages/desk";
import { appendGuestMessage, GUEST_MESSAGES_FILE, readGuestMessages } from "../src/guest-messages/store";
import { ARRIVAL_TOOLS, GUEST_TOOL_NAMES, handleGuestTool } from "../src/guest-messages/tools";
import { runHostAlerts, type HostAlert } from "../src/host-alerts/clock";
import { alertProblem } from "../src/host-alerts/guard";
import { HostAlertLedger } from "../src/host-alerts/ledger";
import { arrivalSource } from "../src/host-alerts/sources";
import type { ParsedBookingEmail } from "../src/hub/airbnbEmail";
import { appendBookingEmail } from "../src/hub/bookingEmails";
import { zonedInstant } from "../src/hub/calendar";
import { writeGuestCodes, emptyGuestCodes } from "../src/locks/guestCodes";
import { writeStayCheck, readStayCheck } from "../src/stay-check/store";
import { hostRecordRows, readHostRecords } from "../src/hours-log/hostSources";

/**
 * Arrival messages (#242): each stay's draft from the host's house facts and rules, due two days before check-in or at
 * once for a later booking, a note to the host's agent when it's ready, and the host's approval of the exact text.
 * Made-up stays, made-up confirmation codes, no door code anywhere. The month run steps a fake clock every five
 * minutes through December: nothing waits for a real date.
 */

const NY = "America/New_York";
const HOUSE = { nickname: "Harbor Cottage", address: "12 Scratch Lane", timeZone: NY, checkInTime: "16:00", checkoutTime: "10:30" };
const DOOR = ["7", "3", "5", "0"].join("");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Stay = { checkIn: string; checkout: string; kind: "stay" | "block" };

function writeHub(root: string, stays: Stay[], property: Record<string, unknown> = HOUSE): void {
  writeFileSync(join(root, "hub.json"), JSON.stringify({ schemaVersion: 1, property, calendars: [], stays }));
}

let sent = 0;
function email(root: string, parsed: ParsedBookingEmail, at: Date): void {
  sent += 1;
  const when = new Date(at.getTime() + sent).toISOString();
  appendBookingEmail(root, { at: when, receivedAt: when, from: "automated@airbnb.com", subject: "Reservation", parsed, outcome: "applied" });
}

const booking = (kind: ParsedBookingEmail["kind"], code: string, checkIn: string, checkout: string, times: { in?: string; out?: string } = {}): ParsedBookingEmail => ({
  kind,
  confirmationCode: code,
  checkIn: { date: checkIn, ...(times.in ? { time: times.in } : {}) },
  checkout: { date: checkout, ...(times.out ? { time: times.out } : {}) },
});

function setup(options: { stays?: Stay[]; property?: Record<string, unknown>; start?: string; guestCodesOn?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "arrival-"));
  roots.push(root);
  writeHub(root, options.stays ?? [{ checkIn: "2026-12-12", checkout: "2026-12-14", kind: "stay" }], options.property);
  const clock = { now: new Date(options.start ?? "2026-12-10T22:00:00.000Z") };
  const desk = guestDeskFor(root, { now: () => clock.now, guestCodesOn: () => options.guestCodesOn === true });
  return { root, desk, clock };
}

const ok = (reply: GuestReply) => {
  if (reply.isError) throw new Error(reply.text);
  return reply.structured!;
};

function saveFacts(desk: ReturnType<typeof setup>["desk"]) {
  ok(desk.saveFact({ topic: "check_in", text: "The lockbox is on the porch rail, left of the door." }));
  ok(desk.saveFact({ topic: "wifi", text: "Network HarborGuest, password sunny-harbor." }));
  ok(desk.saveFact({ topic: "parking", text: "Driveway, left side. One car." }));
  ok(desk.saveFact({ topic: "checkout", text: "Start the dishwasher and leave the keys on the counter." }));
}

function saveRules(root: string) {
  writeStayCheck(root, { ...readStayCheck(root), rules: [{ text: "No parties." }, { text: "Quiet after 10 PM." }] });
}

describe("the draft", () => {
  const stay: ArrivalStay = { key: "HMSCRATCHA", checkIn: "2026-12-12", checkout: "2026-12-14", label: "the guest on 12–14 Dec", source: "email", checkInTime: "16:00", checkoutTime: "10:30", from: zonedInstant("2026-12-12", "16:00", NY), until: zonedInstant("2026-12-14", "10:30", NY) };

  it("is the host's own words and the stay's own dates and times, with a placeholder for the code", () => {
    const draft = arrivalDraft({
      stay,
      timeZone: NY,
      nickname: "Harbor Cottage",
      code: "host",
      facts: [
        { topic: "wifi", text: "Network HarborGuest, password sunny-harbor." },
        { topic: "check_in", text: "The lockbox is on the porch rail." },
        { topic: "other", text: "Beach towels are in the hall closet." },
        { topic: "rules", text: "No parties." },
        { topic: "area", text: "The pier is a five-minute walk." },
      ],
    });
    expect(draft.text).toBe(
      [
        "Hi, and welcome! Here's everything you need for your stay at Harbor Cottage.",
        "Check-in is from 4:00 PM on Saturday, Dec 12, and checkout is by 10:30 AM on Monday, Dec 14.",
        ["Getting in: The lockbox is on the porch rail.", `Door code: ${CODE_PLACEHOLDER.host}`, "Wifi: Network HarborGuest, password sunny-harbor."].join("\n"),
        "House rules:\n- No parties.",
        "Nearby: The pier is a five-minute walk.",
        "If anything comes up, just message me here. Enjoy your stay!",
      ].join("\n\n"),
    );
    // "other" facts answer questions; they aren't sent unasked.
    expect(draft.text).not.toContain("Beach towels");
    expect(draft.missing).toEqual(["parking", "checkout"]);
    expect(draft.missingTimes).toEqual([]);
  });

  it("never states a time nobody gave", () => {
    const draft = arrivalDraft({ stay: { ...stay, checkInTime: undefined, checkoutTime: undefined }, timeZone: NY, code: "guest-code", facts: [] });
    expect(draft.text).toContain("Check-in is on Saturday, Dec 12, and checkout is on Monday, Dec 14.");
    expect(draft.text).not.toMatch(/\d:\d\d/);
    expect(draft.text).toContain(`Door code: ${CODE_PLACEHOLDER["guest-code"]}`);
    expect(draft.missingTimes).toEqual(["check-in time", "checkout time"]);
    expect(draft.missing).toEqual(["check_in", "wifi", "parking", "checkout"]);
  });
});

describe("get_arrival_drafts", () => {
  it("lists the stays due within two weeks, ready from two days before check-in, from the host's facts and rules", () => {
    const { root, desk, clock } = setup({ stays: [{ checkIn: "2026-12-12", checkout: "2026-12-14", kind: "stay" }, { checkIn: "2026-12-20", checkout: "2026-12-22", kind: "stay" }, { checkIn: "2027-01-20", checkout: "2027-01-22", kind: "stay" }, { checkIn: "2026-12-15", checkout: "2026-12-17", kind: "block" }] });
    saveFacts(desk);
    saveRules(root);
    const read = ok(desk.arrivalDrafts());
    const stays = read.stays as Record<string, unknown>[];
    expect(stays.map((stay) => [stay.stay, stay.status])).toEqual([
      ["cal:2026-12-12:2026-12-14", "ready"],
      ["cal:2026-12-20:2026-12-22", "not-due-yet"],
    ]);
    expect(stays[0]).toMatchObject({ label: "the guest on 12–14 Dec", checkInTime: "16:00", checkoutTime: "10:30", code: "host", source: "calendar", dueAt: new Date(Date.parse(zonedInstant("2026-12-12", "16:00", NY)) - ARRIVAL_LEAD_MS).toISOString() });
    expect(stays[0]!.missing).toBeUndefined();
    const draft = String(stays[0]!.draft);
    for (const words of ["The lockbox is on the porch rail", "password sunny-harbor", "Driveway, left side", "Start the dishwasher", "- No parties.", "- Quiet after 10 PM."]) expect(draft).toContain(words);
    expect(String(read.next)).toMatch(/1 later stay's draft isn't listed yet/);
    expect(String(read.next)).toMatch(/Nothing is sent to a guest from here/);
    // One stay by its key, even far out.
    expect((ok(desk.arrivalDrafts({ stay: "cal:2027-01-20:2027-01-22" })).stays as unknown[]).length).toBe(1);
    expect(desk.arrivalDrafts({ stay: "cal:2026-12-15:2026-12-17" }).isError).toBe(true);
    clock.now = new Date("2026-12-18T22:00:00.000Z");
    expect((ok(desk.arrivalDrafts()).stays as Record<string, unknown>[]).map((stay) => stay.status)).toEqual(["ready"]);
  });

  it("says what guests need that has nothing saved, and leaves out a topic the host skipped", () => {
    const { desk } = setup();
    ok(desk.saveFact({ topic: "parking", skip: true }));
    const read = ok(desk.arrivalDrafts());
    expect((read.stays as Record<string, unknown>[])[0]!.missing).toEqual(["check_in", "wifi", "checkout"]);
    expect(String(read.next)).toMatch(/Nothing is saved yet for check-in, wifi, checkout/);
    expect(String(read.next)).toMatch(/save_guest_facts/);
  });

  it("uses the booking email's own times, and a late checkout the host allowed", () => {
    const { root, desk, clock } = setup({ stays: [] });
    email(root, booking("confirmed", "HMSCRATCHA", "2026-12-12", "2026-12-14", { in: "15:00", out: "11:00" }), clock.now);
    appendGuestMessage(root, { at: clock.now.toISOString(), id: "lc_scratch", event: "late-checkout", lateCheckout: { checkout: "2026-12-14", time: "13:00" } });
    const stay = (ok(desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!;
    expect(stay).toMatchObject({ stay: "HMSCRATCHA", source: "email", checkInTime: "15:00", checkoutTime: "13:00" });
    expect(String(stay.draft)).toContain("Check-in is from 3:00 PM on Saturday, Dec 12, and checkout is by 1:00 PM on Monday, Dec 14.");
  });

  it("points to the stay's private link when guest codes are on, and to the host otherwise", () => {
    const off = setup();
    writeGuestCodes(off.root, { ...emptyGuestCodes(), mode: "automatic" });
    expect((ok(off.desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!.code).toBe("host");
    const on = setup({ guestCodesOn: true });
    writeGuestCodes(on.root, { ...emptyGuestCodes(), mode: "automatic" });
    const read = ok(on.desk.arrivalDrafts());
    expect((read.stays as Record<string, unknown>[])[0]).toMatchObject({ code: "guest-code" });
    expect(String((read.stays as Record<string, unknown>[])[0]!.draft)).toContain(CODE_PLACEHOLDER["guest-code"]);
    expect(String(read.next)).toMatch(/private link/);
    // Under ask, only once the host said yes for that stay.
    const ask = setup({ guestCodesOn: true });
    writeGuestCodes(ask.root, { ...emptyGuestCodes(), mode: "ask" });
    expect((ok(ask.desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!.code).toBe("host");
    writeGuestCodes(ask.root, { ...emptyGuestCodes(), mode: "ask", stays: { "cal:2026-12-12:2026-12-14": { yesAt: "2026-12-05T12:00:00.000Z" } } });
    expect((ok(ask.desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!.code).toBe("guest-code");
  });

  it("asks for the time zone first", () => {
    const { desk } = setup({ property: { nickname: "Harbor Cottage" } });
    expect(desk.arrivalDrafts().isError).toBe(true);
    expect(desk.dueArrivals()).toEqual([]);
  });
});

describe("save_arrival_message", () => {
  const KEY = "cal:2026-12-12:2026-12-14";

  it("counts as approved only with the host's code for that exact text and stay", () => {
    const { root, desk, clock } = setup();
    saveFacts(desk);
    const draft = String((ok(desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!.draft);
    const preview = ok(desk.saveArrival({ stay: KEY, text: draft }));
    expect(preview.preview).toBe(draft);
    const code = (preview.confirmation as { code: string }).code;
    expect(readGuestMessages(root).some((record) => record.event === "arrival-approved")).toBe(false);
    // A different text, or another stay, doesn't redeem it.
    expect(desk.saveArrival({ stay: KEY, text: `${draft} See you soon!`, confirmation: code }).isError).toBe(true);
    const fresh = ok(desk.saveArrival({ stay: KEY, text: draft }));
    const fresher = (fresh.confirmation as { code: string }).code;
    clock.now = new Date(clock.now.getTime() + 11 * 60_000);
    expect(desk.saveArrival({ stay: KEY, text: draft, confirmation: fresher }).isError).toBe(true);
    const again = (ok(desk.saveArrival({ stay: KEY, text: draft })).confirmation as { code: string }).code;
    const saved = ok(desk.saveArrival({ stay: KEY, text: draft, confirmation: again }));
    expect(saved).toMatchObject({ approved: true, stay: KEY });
    expect(String(saved.next)).toMatch(/swap the placeholder/);
    expect(readGuestMessages(root).filter((record) => record.event === "arrival-approved").map((record) => record.reply)).toEqual([draft]);
    const listed = (ok(desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!;
    expect(listed).toMatchObject({ status: "approved", approved: draft });
    // The host's yes is an owner row in the hours log (#238), like an approved guest reply; a told note isn't.
    desk.markArrivalsTold([{ stay: KEY, checkIn: "2026-12-12", checkout: "2026-12-14", fingerprint: "x" }]);
    const rows = hostRecordRows(readHostRecords(root)).filter((row) => /arrival/i.test(row.task));
    expect(rows.map((row) => [row.kind, row.task])).toEqual([["approve-guest-reply", "Approved the arrival message for the guest on 12–14 Dec"]]);
  });

  it("refuses a message with a door code in it, and keeps nothing", () => {
    const { root, desk } = setup();
    const reply = desk.saveArrival({ stay: KEY, text: `Welcome! Door code: ${DOOR}` });
    expect(reply.isError).toBe(true);
    expect(reply.text).not.toContain(DOOR);
    expect(readFileSync(join(root, "hub.json"), "utf8")).not.toContain(DOOR);
    expect(() => readFileSync(join(root, GUEST_MESSAGES_FILE), "utf8")).toThrow();
  });

  it("records that the host writes it themselves, and no note comes for it", () => {
    const { desk } = setup();
    expect(desk.dueArrivals()).toHaveLength(1);
    ok(desk.saveArrival({ stay: KEY, skip: true }));
    expect(desk.dueArrivals()).toEqual([]);
    expect((ok(desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!.status).toBe("host-writing");
  });

  it("an approved message is out of date once the stay's dates or times change", () => {
    const { root, desk, clock } = setup({ stays: [] });
    email(root, booking("confirmed", "HMSCRATCHA", "2026-12-12", "2026-12-14", { in: "15:00", out: "11:00" }), clock.now);
    const draft = String((ok(desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!.draft);
    const code = (ok(desk.saveArrival({ stay: "HMSCRATCHA", text: draft })).confirmation as { code: string }).code;
    ok(desk.saveArrival({ stay: "HMSCRATCHA", text: draft, confirmation: code }));
    expect(desk.dueArrivals()).toEqual([]);
    email(root, booking("changed", "HMSCRATCHA", "2026-12-12", "2026-12-14", { in: "13:00", out: "11:00" }), clock.now);
    expect((ok(desk.arrivalDrafts()).stays as Record<string, unknown>[])[0]!.status).toBe("changed-since-approved");
    const due = desk.dueArrivals();
    expect(due).toHaveLength(1);
    expect(due[0]!.text).toMatch(/^The booking for the stay from Saturday, Dec 12 to Monday, Dec 14 changed after the host approved its arrival message/);
  });

  it("is listed as two tools, apart from the guest-message ones", () => {
    const { desk } = setup();
    expect(ARRIVAL_TOOLS.map((tool) => tool.name)).toEqual(["get_arrival_drafts", "save_arrival_message"]);
    expect(GUEST_TOOL_NAMES.has("get_arrival_drafts")).toBe(false);
    expect(handleGuestTool(desk, "get_arrival_drafts", {})?.isError).toBe(false);
    expect(handleGuestTool(desk, "save_arrival_message", { stay: KEY, skip: true })?.isError).toBe(false);
  });
});

describe("a month of stays on a stepped clock", () => {
  const STEP = 5 * 60_000;
  const local = (ymd: string, hm: string) => Date.parse(zonedInstant(ymd, hm, NY));

  it("each stay's note comes once, on time; a same-day booking within minutes; a cancelled stay and a block never", async () => {
    const start = new Date(zonedInstant("2026-12-01", "00:00", NY));
    const { root, desk, clock } = setup({
      start: start.toISOString(),
      stays: [
        { checkIn: "2026-12-03", checkout: "2026-12-05", kind: "stay" },
        { checkIn: "2026-12-07", checkout: "2026-12-09", kind: "stay" },
        { checkIn: "2026-12-14", checkout: "2026-12-16", kind: "block" },
        { checkIn: "2026-12-20", checkout: "2026-12-23", kind: "stay" },
      ],
    });
    saveFacts(desk);
    const ledger = new HostAlertLedger(root, () => clock.now);
    const told: { at: number; alert: HostAlert }[] = [];
    const sink = async (alert: HostAlert) => {
      told.push({ at: clock.now.getTime(), alert });
      return "cleaning";
    };
    const events: { at: number; run: () => void }[] = [
      // Booked on the 1st for the 10th to the 12th, with the email's own times.
      { at: local("2026-12-01", "09:00"), run: () => email(root, booking("confirmed", "HMSCRATCHB", "2026-12-10", "2026-12-12", { in: "15:00", out: "11:00" }), clock.now) },
      // Booked, then cancelled before it was due.
      { at: local("2026-12-02", "10:00"), run: () => email(root, booking("confirmed", "HMSCRATCHC", "2026-12-17", "2026-12-19", { in: "15:00", out: "11:00" }), clock.now) },
      { at: local("2026-12-12", "10:00"), run: () => email(root, booking("cancelled", "HMSCRATCHC", "2026-12-17", "2026-12-19"), clock.now) },
      // The 10th's guest moves check-in to 1 PM the morning before: a fresh note.
      { at: local("2026-12-09", "08:00"), run: () => email(root, booking("changed", "HMSCRATCHB", "2026-12-10", "2026-12-12", { in: "13:00", out: "11:00" }), clock.now) },
      // A late checkout allowed after check-in on the 20th: no new note.
      { at: local("2026-12-21", "09:00"), run: () => appendGuestMessage(root, { at: clock.now.toISOString(), id: "lc_scratch", event: "late-checkout", lateCheckout: { checkout: "2026-12-23", time: "13:00" } }) },
      // A same-day booking at 1:07 PM for check-in at 4 PM.
      {
        at: local("2026-12-25", "13:07"),
        run: () =>
          writeHub(root, [
            { checkIn: "2026-12-03", checkout: "2026-12-05", kind: "stay" },
            { checkIn: "2026-12-07", checkout: "2026-12-09", kind: "stay" },
            { checkIn: "2026-12-14", checkout: "2026-12-16", kind: "block" },
            { checkIn: "2026-12-20", checkout: "2026-12-23", kind: "stay" },
            { checkIn: "2026-12-25", checkout: "2026-12-27", kind: "stay" },
          ]),
      },
      // A booking made at 9 PM for that same night, after the usual 4 PM check-in.
      { at: local("2026-12-29", "21:00"), run: () => email(root, booking("confirmed", "HMSCRATCHD", "2026-12-29", "2026-12-31", { in: "16:00", out: "11:00" }), clock.now) },
    ].sort((a, b) => a.at - b.at);
    const end = local("2027-01-01", "00:00");
    for (let t = start.getTime(); t < end; t += STEP) {
      clock.now = new Date(t);
      while (events.length && events[0]!.at <= t) events.shift()!.run();
      const result = await runHostAlerts({ sources: [arrivalSource(desk)], ledger, sinkFor: () => sink, now: clock.now, label: "12 Scratch Lane" });
      expect(result.failed, clock.now.toISOString()).toEqual([]);
      expect(result.withheld).toEqual([]);
    }

    const lines = told.map(({ at, alert }) => [new Date(at).toISOString(), alert.text.split(".")[0]]);
    expect(lines).toEqual([
      [new Date(local("2026-12-01", "16:00")).toISOString(), "The arrival message for the stay from Thursday, Dec 3 to Saturday, Dec 5 is ready"],
      [new Date(local("2026-12-05", "16:00")).toISOString(), "The arrival message for the stay from Monday, Dec 7 to Wednesday, Dec 9 is ready"],
      [new Date(local("2026-12-08", "15:00")).toISOString(), "The arrival message for the stay from Thursday, Dec 10 to Saturday, Dec 12 is ready"],
      [new Date(local("2026-12-09", "08:00")).toISOString(), "The booking for the stay from Thursday, Dec 10 to Saturday, Dec 12 changed, so the arrival message needs new dates or times"],
      [new Date(local("2026-12-18", "16:00")).toISOString(), "The arrival message for the stay from Sunday, Dec 20 to Wednesday, Dec 23 is ready"],
      [new Date(local("2026-12-25", "13:10")).toISOString(), "The arrival message for the stay from Friday, Dec 25 to Sunday, Dec 27 is ready"],
      [new Date(local("2026-12-29", "21:00")).toISOString(), "The arrival message for the stay from Tuesday, Dec 29 to Thursday, Dec 31 is ready"],
    ]);
    // The same-day ones say so.
    expect(told[5]!.alert.text).toMatch(/They check in today at 4:00 PM, so it's worth sending soon/);
    expect(told[6]!.alert.text).toMatch(/They check in today at 4:00 PM, so it's worth sending soon/);
    // No note holds a code-like number or a phone number, so the guard never withholds one.
    for (const { alert } of told) expect(alertProblem(alert.text, { label: "12 Scratch Lane" })).toBeUndefined();
    // Each is told once in the desk's own record, too.
    expect(readGuestMessages(root).filter((record) => record.event === "arrival-told")).toHaveLength(7);
  });
});
