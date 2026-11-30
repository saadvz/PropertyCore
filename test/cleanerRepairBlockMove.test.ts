import { afterEach, describe, expect, it } from "vitest";
import { setCleanerCalendarFetch, type LiveDesk } from "../src/cleaner-core/liveDesk";
import { emptyFixer, writeFixer, type SavedBlock } from "../src/fixer-core/store";
import { cleanupDesks, ok, openDesk, PIN_KEY, refused, setUp, testClock } from "./cleanerDeskHarness";
import { approvedOnDesk } from "./hostApproval";
import { CALENDAR_URL, CLEANER, HOST } from "./wiringProof";

/**
 * The turnover clean around a repair block (#243): Cleaner Core reads the blocks the host saved in Fixer Core, tells
 * the host once that the clean belongs after the repairs, and move_cleaning (the host's yes, the cleaner's YES) puts it
 * there. Nothing moves and nothing is texted on its own. 555 numbers, a made-up calendar.
 */

// Checkout Sunday Oct 18 at 11:00 New York; with the next stay, the next guests check in Thursday Oct 22 at 16:00.
function calendar(next: boolean): void {
  const body = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:stay-a",
    "DTSTART;VALUE=DATE:20261014",
    "DTEND;VALUE=DATE:20261018",
    "SUMMARY:Guest",
    "END:VEVENT",
    ...(next ? ["BEGIN:VEVENT", "UID:stay-b", "DTSTART;VALUE=DATE:20261022", "DTEND;VALUE=DATE:20261026", "SUMMARY:Next guest", "END:VEVENT"] : []),
    "END:VCALENDAR",
    "",
  ].join("\n");
  setCleanerCalendarFetch(async (url) => ({ status: url === CALENDAR_URL ? 200 : 404, url, async text() { return url === CALENDAR_URL ? body : ""; } }));
}

afterEach(() => cleanupDesks());

/** Fixer Core active on the same property, with these repair blocks saved (as save_repair_block keeps them). */
function saveBlocks(root: string, blocks: { firstDay: string; lastDay: string }[], options: { off?: true } = {}): void {
  const file = emptyFixer();
  file.settings.activatedAt = "2026-10-01T12:00:00.000Z";
  if (options.off) file.offAt = "2026-10-02T12:00:00.000Z";
  file.repairBlocks = blocks.map((block, i): SavedBlock => ({ id: `blk_test000${i}`, ...block, jobIds: [], savedAt: "2026-10-01T12:00:00.000Z" }));
  writeFixer(root, file);
}

async function opened(next = true) {
  const clock = testClock();
  const desk = openDesk([HOST, CLEANER], "0", clock.now);
  calendar(next);
  await setUp(desk.desk, { groupChat: "cleaner-only" });
  await desk.desk.inbound({ id: "opt-in", from: CLEANER, text: "YES" });
  return { ...desk, clock };
}

async function alerts(desk: LiveDesk): Promise<string[]> {
  return (ok(await desk.checkNow()).alerts as string[]) ?? [];
}

async function turn(desk: LiveDesk): Promise<Record<string, unknown>> {
  return (ok(await desk.getTurns()).turns as Record<string, unknown>[])[0]!;
}

describe("the turnover clean around a repair block (#243)", () => {
  it("tells the host once that the clean belongs after the repairs, and moves it only on the host's yes", async () => {
    const { desk, root, sms } = await opened();
    // The crew works Monday and Tuesday after Sunday's checkout; the next guests come Thursday.
    saveBlocks(root, [{ firstDay: "2026-10-19", lastDay: "2026-10-20" }]);
    const sent = sms.sent.length;
    const noted = await alerts(desk);
    expect(noted).toContain("At 12 Practice Lane, Teaneck, NJ 07666, the repairs on Monday, Oct 19 to Tuesday, Oct 20 come after the Sunday, Oct 18 checkout, so the cleaning would be done before the crew. Move it to Wednesday, Oct 21 at 11:00 AM, after the repairs? The cleaner gets an update and has to reply YES.");
    expect(await turn(desk)).toMatchObject({ repairBlock: { firstDay: "2026-10-19", lastDay: "2026-10-20", moveCleaning: { checkout: "2026-10-18", date: "2026-10-21", time: "11:00" } } });
    // Told once, and nothing went to the cleaner.
    expect((await alerts(desk)).filter((line) => line.includes("repairs"))).toEqual([]);
    expect(sms.sent.length).toBe(sent);

    const moved = ok(await approvedOnDesk((confirmation) => desk.moveCleaning({ checkout: "2026-10-18", date: "2026-10-21", time: "11:00", ...(confirmation ? { confirmation } : {}) }, PIN_KEY)));
    expect(moved.applied).toBe(true);
    expect(sms.sent.at(-1)).toMatchObject({ to: CLEANER, body: "Update: the cleaning at 12 Practice Lane, Teaneck, NJ 07666 is now Wednesday, Oct 21 at 11:00 AM. Reply YES to take it, or NO if you can't." });
    // Moved after the block: settled.
    const after = await turn(desk);
    expect(after.repairBlock).toBeUndefined();
    expect(after.movedTo).toBe("Wednesday, Oct 21 at 11:00 AM");
  });

  it("says there's no room when the repairs end too close to the next check-in", async () => {
    const { desk, root } = await opened();
    // Repairs Monday to Thursday morning's eve: a clean Thursday 11 AM is 5 hours before check-in, which fits.
    saveBlocks(root, [{ firstDay: "2026-10-19", lastDay: "2026-10-21" }]);
    expect(await turn(desk)).toMatchObject({ repairBlock: { moveCleaning: { date: "2026-10-22", time: "11:00" } } });
    // Repairs through Thursday itself: the clean would be Friday, after the guests arrived.
    saveBlocks(root, [{ firstDay: "2026-10-19", lastDay: "2026-10-22" }]);
    expect(await alerts(desk)).toContain("At 12 Practice Lane, Teaneck, NJ 07666, the repairs on Monday, Oct 19 to Thursday, Oct 22 come after the Sunday, Oct 18 checkout, and the next guests check in Thursday, Oct 22 at 4:00 PM. That leaves under 3 hours to clean after the repairs. Decide whether the repairs end a day sooner or the crew leaves it ready.");
    expect(await turn(desk)).toMatchObject({ repairBlock: { firstDay: "2026-10-19", lastDay: "2026-10-22", noRoom: true } });
  });

  it("with no next booking, lets the clean move past the 7 days to the day after a long block", async () => {
    const { desk, root } = await opened(false);
    // Without a block, 7 days is the most.
    expect(refused(await desk.moveCleaning({ checkout: "2026-10-18", date: "2026-10-29", time: "11:00" }, PIN_KEY)).error).toContain("at most 7 days past checkout");
    saveBlocks(root, [{ firstDay: "2026-10-20", lastDay: "2026-10-28" }]);
    expect(await turn(desk)).toMatchObject({ repairBlock: { moveCleaning: { date: "2026-10-29", time: "11:00" } } });
    const moved = ok(await approvedOnDesk((confirmation) => desk.moveCleaning({ checkout: "2026-10-18", date: "2026-10-29", time: "11:00", ...(confirmation ? { confirmation } : {}) }, PIN_KEY)));
    expect(moved.applied).toBe(true);
    // Still no further than the day after the block.
    expect(refused(await desk.moveCleaning({ checkout: "2026-10-18", date: "2026-10-30", time: "11:00" }, PIN_KEY)).error).toContain("at most 7 days past checkout");
  });

  it("ignores blocks while Fixer Core is off, and a fixer.json it can't read", async () => {
    const { desk, root } = await opened();
    saveBlocks(root, [{ firstDay: "2026-10-19", lastDay: "2026-10-20" }], { off: true });
    expect((await alerts(desk)).filter((line) => line.includes("repairs"))).toEqual([]);
    expect((await turn(desk)).repairBlock).toBeUndefined();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(`${root}/fixer.json`, "{ not json");
    expect((await turn(desk)).repairBlock).toBeUndefined();
    expect((await alerts(desk)).filter((line) => line.includes("repairs"))).toEqual([]);
  });
});
