import { describe, expect, it } from "vitest";
import { cleaningAroundBlock, latestMoveDay, type CleaningGap } from "../src/cleaner-core/repairBlockClean";

const TZ = "America/New_York";
/** Checkout Tue 1 Dec at 11 AM, next check-in Thu 10 Dec at 4 PM, New York. */
const GAP: CleaningGap = { checkoutDate: "2026-12-01", checkoutAt: "2026-12-01T16:00:00.000Z", nextCheckInDate: "2026-12-10", nextCheckInAt: "2026-12-10T21:00:00.000Z" };

describe("cleaningAroundBlock", () => {
  it("moves the clean to the day after a block that starts on the checkout day, at the checkout time", () => {
    expect(cleaningAroundBlock(GAP, [{ firstDay: "2026-12-01", lastDay: "2026-12-04" }], TZ)).toEqual({ block: { firstDay: "2026-12-01", lastDay: "2026-12-04" }, move: { date: "2026-12-05", time: "11:00" } });
  });

  it("also for a block that starts later in the gap, and after the last of several", () => {
    const blocks = [
      { firstDay: "2026-12-03", lastDay: "2026-12-04" },
      { firstDay: "2026-12-06", lastDay: "2026-12-07" },
    ];
    expect(cleaningAroundBlock(GAP, blocks, TZ)).toMatchObject({ move: { date: "2026-12-08", time: "11:00" } });
  });

  it("leaves a cleaning alone when no block is in its gap", () => {
    expect(cleaningAroundBlock(GAP, [], TZ)).toBeUndefined();
    // Before the checkout: the stay itself would collide; that's Fixer Core's urgent note.
    expect(cleaningAroundBlock(GAP, [{ firstDay: "2026-11-20", lastDay: "2026-11-25" }], TZ)).toBeUndefined();
    // On or after the next check-in day: a later turnover's.
    expect(cleaningAroundBlock(GAP, [{ firstDay: "2026-12-10", lastDay: "2026-12-12" }], TZ)).toBeUndefined();
    // No time yet: nothing to move.
    expect(cleaningAroundBlock({ ...GAP, checkoutAt: null }, [{ firstDay: "2026-12-01", lastDay: "2026-12-04" }], TZ)).toBeUndefined();
  });

  it("is settled once the cleaning was moved after the block", () => {
    const block = [{ firstDay: "2026-12-01", lastDay: "2026-12-04" }];
    expect(cleaningAroundBlock({ ...GAP, movedDate: "2026-12-05" }, block, TZ)).toBeUndefined();
    expect(cleaningAroundBlock({ ...GAP, movedDate: "2026-12-02" }, block, TZ)).toMatchObject({ move: { date: "2026-12-05" } });
  });

  it("says there's no room when the start isn't 3 hours before the next check-in", () => {
    // The block ends Wed 9 Dec; the next guests come Thu 10 Dec at 1 PM: an 11 AM clean is 2 hours before.
    const tight = { ...GAP, nextCheckInAt: "2026-12-10T18:00:00.000Z" };
    expect(cleaningAroundBlock(tight, [{ firstDay: "2026-12-02", lastDay: "2026-12-09" }], TZ)).toEqual({ block: { firstDay: "2026-12-02", lastDay: "2026-12-09" }, noRoom: true });
    // With check-in at 2 PM, exactly 3 hours, it fits.
    expect(cleaningAroundBlock({ ...GAP, nextCheckInAt: "2026-12-10T19:00:00.000Z" }, [{ firstDay: "2026-12-02", lastDay: "2026-12-09" }], TZ)).toMatchObject({ move: { date: "2026-12-10", time: "11:00" } });
  });

  it("with no next booking, counts a block that starts within 7 days of checkout, however long", () => {
    const open = { ...GAP, nextCheckInDate: null, nextCheckInAt: null };
    expect(cleaningAroundBlock(open, [{ firstDay: "2026-12-08", lastDay: "2026-12-30" }], TZ)).toMatchObject({ move: { date: "2026-12-31", time: "11:00" } });
    expect(cleaningAroundBlock(open, [{ firstDay: "2026-12-09", lastDay: "2026-12-30" }], TZ)).toBeUndefined();
  });

  it("keeps the local clock across a time change", () => {
    // Checkout Sun 1 Nov 2026 at 10 AM (EST, after the change); the block ran over the weekend before.
    const fall = { checkoutDate: "2026-10-30", checkoutAt: "2026-10-30T14:00:00.000Z", nextCheckInDate: null, nextCheckInAt: null };
    expect(cleaningAroundBlock(fall, [{ firstDay: "2026-10-30", lastDay: "2026-11-01" }], TZ)).toMatchObject({ move: { date: "2026-11-02", time: "10:00" } });
  });
});

describe("latestMoveDay", () => {
  it("is 7 days past checkout, or the day after a block that starts within them", () => {
    expect(latestMoveDay("2026-12-01", [])).toBe("2026-12-08");
    expect(latestMoveDay("2026-12-01", [{ firstDay: "2026-12-03", lastDay: "2026-12-20" }])).toBe("2026-12-21");
    expect(latestMoveDay("2026-12-01", [{ firstDay: "2026-12-10", lastDay: "2026-12-20" }])).toBe("2026-12-08");
  });
});
