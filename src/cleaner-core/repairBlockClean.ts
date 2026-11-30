import { addCalendarDays, zonedInstant } from "../hub/calendar";
import { zonedParts } from "../core/timezone";
import { MOVE_CHECK_IN_LEAD_MS, MOVE_MAX_DAYS } from "./core";

/**
 * The turnover clean around a repair block (#243). Pure. A repair block (days the host closed for a crew, saved in
 * Fixer Core) that starts on or after a cleaning's checkout day, and before the next check-in day, means the clean
 * belongs after the repairs: done before them, the next guests arrive to the crew's dust. With no next booking, a
 * block counts when it starts within the 7 days a cleaning can move. The clean goes to the day after the block's last
 * day, at the checkout clock time, after the last block when there are several. When that start isn't at least 3 hours
 * before the next check-in, there's no room, and the host has to decide.
 */

export interface BlockDays {
  firstDay: string;
  lastDay: string;
}

/** The parts of a cleaning the rule reads, as the engine's job view gives them. */
export interface CleaningGap {
  checkoutDate: string;
  /** The checkout instant, once its time is known. */
  checkoutAt: string | null;
  nextCheckInDate: string | null;
  nextCheckInAt: string | null;
  /** The day it was moved to (move_cleaning), when moved. */
  movedDate?: string;
}

export type BlockCleaning = { block: BlockDays; move: { date: string; time: string } } | { block: BlockDays; noRoom: true };

/** The block a cleaning should move after, and where to: or undefined when no block is in its gap, or it already is after. */
export function cleaningAroundBlock(gap: CleaningGap, blocks: readonly BlockDays[], timeZone: string): BlockCleaning | undefined {
  if (!gap.checkoutAt) return undefined;
  const limit = gap.nextCheckInDate ?? addCalendarDays(gap.checkoutDate, MOVE_MAX_DAYS);
  const inGap = blocks.filter((block) => block.firstDay >= gap.checkoutDate && (gap.nextCheckInDate ? block.firstDay < limit : block.firstDay <= limit));
  if (inGap.length === 0) return undefined;
  const block = [...inGap].sort((a, b) => b.lastDay.localeCompare(a.lastDay))[0]!;
  const date = addCalendarDays(block.lastDay, 1);
  if (gap.movedDate && gap.movedDate >= date) return undefined;
  const { hour, minute } = zonedParts(new Date(gap.checkoutAt), timeZone);
  const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  if (gap.nextCheckInAt && Date.parse(zonedInstant(date, time, timeZone)) > Date.parse(gap.nextCheckInAt) - MOVE_CHECK_IN_LEAD_MS) return { block, noRoom: true };
  return { block, move: { date, time } };
}

/** With no next check-in, the latest day a cleaning may move to: 7 days past checkout, or the day after a block that starts within them. */
export function latestMoveDay(checkoutDate: string, blocks: readonly BlockDays[]): string {
  const week = addCalendarDays(checkoutDate, MOVE_MAX_DAYS);
  const after = blocks.filter((block) => block.firstDay >= checkoutDate && block.firstDay <= week).map((block) => addCalendarDays(block.lastDay, 1));
  return [week, ...after].sort().at(-1)!;
}
