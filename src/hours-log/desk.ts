import { join } from "node:path";
import { zonedParts } from "../core/timezone";
import { ConfirmationBook } from "../operator/confirmations";
import { buildMonth, isMonth, type HoursRow, type Month } from "./month";
import { ROW_KIND_SET, rowKindsFor } from "./codes";
import { changesSince, RULE_VERSIONS, rulesAt, type OwnerRules } from "./ownerRules";
import { DEFAULT_COLUMNS, sheetRows } from "./sheet";
import { readRecords } from "./sources";
import { checkSettings, HoursFileError, readHours, writeHours, type HoursSettings, type MonthMark } from "./store";

/**
 * The hours log's desk for one property (#238): the host reviews and confirms each month in chat, and the
 * agent writes the confirmed month to the host's own spreadsheet with its own connector. Property Core holds
 * no Google token, and texts nobody.
 */

export interface HoursReply {
  text: string;
  structured?: Record<string, unknown>;
  isError: boolean;
}

export interface HoursDeps {
  now: () => Date;
  /** The account has cameras on, so a measured visit's departure time can come from a camera (#237). Off by default. */
  cameras?: () => boolean;
  /**
   * Every version of the owner-row rules, oldest first; the last is the one months are built under. Unset is
   * RULE_VERSIONS. Only tests pass a made-up later version, to prove a rule change rebuilds every month.
   */
  rules?: readonly OwnerRules[];
}

/**
 * What a change of the owner-row rules did to a month the host confirmed: the month built under the rules it
 * was confirmed with, against the month built under the rules now, from the same records. So it's the rule
 * change alone, row by row. `recordsChanged` says the records moved since the confirm as well.
 */
export interface RuleChanges {
  confirmedUnder: number;
  builtUnder: number;
  /** Each version's sentence since the confirm. */
  what: string[];
  added: RowLine[];
  removed: RowLine[];
  changed: (RowLine & { was: Partial<RowLine>; now: Partial<RowLine> })[];
  recordsChanged: boolean;
}

/** A row as the host reads it in the review. */
interface RowLine {
  who: string;
  date: string;
  start: string;
  end: string;
  code: string;
  task: string;
  where: string;
  hours: number;
}

const MAX_WRITTEN = 12;

const CONFIRM_ACTION = "hours-confirm";
const MONTH_HELP = "Give the month as YYYY-MM, like 2026-10.";
const APPROVAL_STALE = "That code has expired, was used, or the rows changed since. Call review_hours again and show the host the month as it is now.";
const NOT_CONFIRMED = "The host hasn't confirmed this month yet. Call review_hours, show them the month, and confirm it with their yes first.";
const CHANGED = "The rows changed since the host confirmed this month, or the owner-row rules did. Call review_hours again and confirm it with the host before exporting.";
const NOT_EXPORTED = "Call export_hours for this month first, write its logs to the host's spreadsheet, then call it again with stored: true.";

const line = (row: HoursRow): RowLine => ({ who: row.participant, date: row.date, start: row.start, end: row.end, code: row.code, task: row.task, where: row.where, hours: row.hours });
const LINE_FIELDS = ["who", "date", "start", "end", "code", "task", "where", "hours"] as const;

/** Row by row (by row id, which is the record's), what's different between two builds of a month. */
function diffRows(before: readonly HoursRow[], after: readonly HoursRow[]): Pick<RuleChanges, "added" | "removed" | "changed"> {
  const was = new Map(before.map((row) => [row.id, row]));
  const now = new Set(after.map((row) => row.id));
  const changed: RuleChanges["changed"] = [];
  for (const row of after) {
    const old = was.get(row.id);
    if (!old) continue;
    const a = line(old);
    const b = line(row);
    const fields = LINE_FIELDS.filter((field) => a[field] !== b[field]);
    if (old.log !== row.log && !fields.includes("who")) fields.unshift("who");
    if (fields.length === 0) continue;
    changed.push({ ...b, was: Object.fromEntries(fields.map((field) => [field, a[field]])), now: Object.fromEntries(fields.map((field) => [field, b[field]])) });
  }
  return { added: after.filter((row) => !was.has(row.id)).map(line), removed: before.filter((row) => !now.has(row.id)).map(line), changed };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const ok = (structured: Record<string, unknown>): HoursReply => ({ text: JSON.stringify(structured), structured, isError: false });
const fail = (text: string): HoursReply => ({ text, isError: true });

const monthName = (month: string) => new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-15T12:00:00Z`));

export class HoursDesk {
  private readonly approvals: ConfirmationBook;
  private readonly history: readonly OwnerRules[];
  private readonly rules: OwnerRules;

  constructor(
    private readonly root: string,
    private readonly deps: HoursDeps,
  ) {
    this.history = deps.rules ?? RULE_VERSIONS;
    this.rules = this.history[this.history.length - 1]!;
    this.approvals = new ConfirmationBook(30 * 60_000, () => deps.now().getTime(), { file: join(root, "hours-approvals.json") });
  }

  /**
   * The month as it's built now, under the current owner-row rules. A month the host confirmed before #18 is
   * built with the row kinds it was confirmed with, so it keeps its rows and fingerprint and still exports (#18),
   * until the rules change: then it's rebuilt with every kind, like every other month, for the host to confirm again.
   */
  private month(month: string, rules: OwnerRules = this.rules): Month {
    const file = readHours(this.root);
    const mark = file.months[month];
    const kinds = mark && mark.rulesVersion === rules.version ? rowKindsFor(mark.kindSet) : undefined;
    return buildMonth(this.records(), month, file.settings, { ...(mark?.ownerFacts ? { kept: mark.ownerFacts } : {}), ...(kinds ? { kinds } : {}), rules });
  }

  private records() {
    return readRecords(this.root, { cameras: this.deps.cameras?.() === true, now: this.deps.now() });
  }

  /** True while a confirmed month's rows and rules are still the ones the host confirmed. */
  private matches(mark: MonthMark, built: Month): boolean {
    return mark.fingerprint === built.fingerprint && mark.rulesVersion === this.rules.version;
  }

  /**
   * A confirmed month that no longer matches, in one line for the host. When the rules changed, the month is
   * also built under the rules it was confirmed with, so the host sees which rows the change itself moved.
   */
  private changes(month: string, mark: MonthMark, built: Month, timeZone: string): { changes?: RuleChanges; line: string } {
    const lines: string[] = [];
    let changes: RuleChanges | undefined;
    if (mark.rulesVersion !== this.rules.version) {
      const what = changesSince(this.history, mark.rulesVersion, this.rules.version);
      lines.push(`The owner-row rules changed since the host confirmed ${monthName(month)} (version ${mark.rulesVersion} to ${this.rules.version}${what.length ? `: ${what.join(" ")}` : ""}), so the month was rebuilt under the new rules.`);
      const old = rulesAt(this.history, mark.rulesVersion);
      if (old) {
        const before = this.month(month, old);
        changes = { confirmedUnder: old.version, builtUnder: this.rules.version, what, ...diffRows(before.rows, built.rows), recordsChanged: before.fingerprint !== mark.fingerprint };
        const { added, removed, changed } = changes;
        const moved = [added.length ? `${plural(added.length, "row")} added` : "", removed.length ? `${plural(removed.length, "row")} removed` : "", changed.length ? `${plural(changed.length, "row")} changed` : ""].filter(Boolean);
        lines.push(moved.length ? `The change itself: ${moved.join(", ")}. Show the host each one from changes.` : "The change itself moved no row in this month.");
        if (changes.recordsChanged) lines.push("The records changed since the confirm as well.");
      }
    } else {
      lines.push(`The rows changed since the host confirmed ${monthName(month)}.`);
    }
    lines.push("Confirm the month again before it exports.");
    const written = mark.exportedAt ?? mark.writtenBefore?.at(-1);
    if (written) {
      const p = zonedParts(new Date(written), timeZone);
      lines.push(`It's already in the host's spreadsheet, written ${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}: the next export replaces that month there.`);
    }
    return { ...(changes ? { changes } : {}), line: lines.join(" ") };
  }

  /** A broken hours.json is a plain refusal, and nothing is written over it. */
  private guarded(run: () => HoursReply): HoursReply {
    try {
      return run();
    } catch (error) {
      if (error instanceof HoursFileError) return fail(error.message);
      throw error;
    }
  }

  /** True once the month has ended at the property. */
  private over(month: string): boolean {
    const timeZone = this.records().timeZone ?? "America/New_York";
    const p = zonedParts(this.deps.now(), timeZone);
    return month < `${p.year}-${String(p.month).padStart(2, "0")}`;
  }

  /** The month's rows by log, what needs the host, the checkout check, and a code for the host's yes. With the code, it confirms. */
  review(month: unknown, confirmation?: unknown): HoursReply {
    return this.guarded(() => this.reviewMonth(month, confirmation));
  }

  private reviewMonth(month: unknown, confirmation?: unknown): HoursReply {
    if (!isMonth(month)) return fail(MONTH_HELP);
    const built = this.month(month);
    const file = readHours(this.root);
    const mark = file.months[month];
    const stillMatches = mark ? this.matches(mark, built) : false;
    const changed = mark && !stillMatches ? this.changes(month, mark, built, this.records().timeZone ?? "America/New_York") : undefined;
    const needs = changed ? [changed.line, ...built.needs] : built.needs;
    const summary = {
      month,
      rulesVersion: this.rules.version,
      logs: built.logs.map((log) => ({ name: log.name, hours: log.hours, rows: log.rows.map(({ id: _id, log: _log, kind: _kind, timing, ...row }) => ({ ...row, timing })) })),
      needs,
      reconcile: built.reconcile,
      ...(mark ? { confirmed: { at: mark.confirmedAt, rulesVersion: mark.rulesVersion, stillMatches, ...(mark.exportedAt ? { exportedAt: mark.exportedAt } : {}) } } : {}),
      ...(changed?.changes ? { changes: changed.changes } : {}),
    };
    if (!this.over(month)) return { ...ok({ ...summary, next: `${monthName(month)} isn't over yet, so it can't be confirmed. Show the host the rows so far if they asked.` }), text: `${monthName(month)} isn't over yet, so it can't be confirmed. ${JSON.stringify(summary)}` };
    if (typeof confirmation === "string" && confirmation.trim()) {
      try {
        this.approvals.redeem(confirmation, CONFIRM_ACTION, month, built.fingerprint);
      } catch {
        return fail(APPROVAL_STALE);
      }
      // A month confirmed again under the same rules keeps the kinds it was first confirmed with; a new one, or
      // one rebuilt under new rules, has every kind.
      const kindSet = mark && mark.rulesVersion === this.rules.version ? mark.kindSet : ROW_KIND_SET;
      // An earlier export stays on record, so the next one replaces it in the host's spreadsheet.
      const writtenBefore = [...(mark?.writtenBefore ?? []), ...(mark?.exportedAt ? [mark.exportedAt] : [])].slice(-MAX_WRITTEN);
      file.months[month] = {
        confirmedAt: this.deps.now().toISOString(),
        fingerprint: built.fingerprint,
        rulesVersion: built.rulesVersion,
        rows: built.rows.length,
        ownerFacts: built.ownerFacts,
        ...(kindSet !== undefined ? { kindSet } : {}),
        ...(writtenBefore.length ? { writtenBefore } : {}),
      };
      writeHours(this.root, file);
      return ok({ month, confirmed: true, rows: built.rows.length, next: "Confirmed. Call export_hours with this month to write it to the host's spreadsheet." });
    }
    const totals = built.logs.map((log) => `${log.name} ${log.hours} hours`).join(", ");
    const question = `Confirm the ${monthName(month)} hours log: ${built.rows.length} rows${totals ? ` (${totals})` : ""}${built.needs.length ? `, with ${built.needs.length} thing${built.needs.length === 1 ? "" : "s"} to check first` : ""}?`;
    return ok({
      ...summary,
      confirmation: this.approvals.issue(CONFIRM_ACTION, month, built.fingerprint, question),
      next: "Show the host each log's rows and every line in needs. Ask the question in confirmation.question. Only after their yes, call review_hours again with this month and the code. Don't tell the host what counts toward any tax test.",
    });
  }

  /** A confirmed month's logs as spreadsheet rows, in the host's columns. With stored: true, records that the agent wrote them. */
  export(month: unknown, stored?: unknown): HoursReply {
    return this.guarded(() => this.exportMonth(month, stored));
  }

  private exportMonth(month: unknown, stored?: unknown): HoursReply {
    if (!isMonth(month)) return fail(MONTH_HELP);
    const file = readHours(this.root);
    const mark = file.months[month];
    if (!mark) return fail(NOT_CONFIRMED);
    const built = this.month(month);
    if (!this.matches(mark, built)) return fail(CHANGED);
    if (stored === true) {
      if (mark.handedOut?.fingerprint !== built.fingerprint) return fail(NOT_EXPORTED);
      file.months[month] = { ...mark, exportedAt: this.deps.now().toISOString() };
      writeHours(this.root, file);
      return ok({ month, exported: true, next: "Tell the host the month is in their spreadsheet." });
    }
    const columns = file.settings.columns ?? DEFAULT_COLUMNS;
    file.months[month] = { ...mark, handedOut: { at: this.deps.now().toISOString(), fingerprint: built.fingerprint } };
    writeHours(this.root, file);
    const written = mark.exportedAt ?? mark.writtenBefore?.at(-1);
    const replace = written
      ? `This month is already in the host's spreadsheet from an earlier export (${written}). Replace that month's rows in each tab with these, so no row is there twice and none of the old ones stay. `
      : "";
    return ok({
      month,
      ...(file.settings.sheet ? { sheet: file.settings.sheet } : {}),
      ...(written ? { replaces: { writtenAt: written } } : {}),
      logs: built.logs.map((log) => ({ name: log.name, tab: `${log.name} ${month}`, rows: sheetRows(log.rows, columns) })),
      next: `${replace}Write each log to the host's spreadsheet${file.settings.sheet ? `, ${file.settings.sheet}` : ""}, with the spreadsheet connector they already use with you: Google Sheets, Excel, or another. Its rows as given, header first, one tab per log unless the host keeps them elsewhere. If none is connected, or you don't know which spreadsheet, ask the host where they want the log written, and save it with save_hours_settings. Change no cell. Then call export_hours with this month and stored: true.`,
    });
  }

  /** The host's codes, minutes, columns, owner name and spreadsheet. Each given field replaces the saved one. */
  saveSettings(input: HoursSettings): HoursReply {
    return this.guarded(() => this.save(input));
  }

  private save(input: HoursSettings): HoursReply {
    const file = readHours(this.root);
    const next: HoursSettings = { ...file.settings };
    for (const key of ["codes", "kindCodes", "columns", "ownerName", "sheet"] as const) {
      if (input[key] !== undefined) (next as Record<string, unknown>)[key] = input[key];
    }
    const refusal = checkSettings(next);
    if (refusal) return fail(refusal);
    writeHours(this.root, { ...file, settings: next });
    return ok({ saved: true, settings: next, next: "Saved. Months the host already confirmed need a new review if their rows changed." });
  }
}

export function hoursDeskFor(root: string, deps: HoursDeps): HoursDesk {
  return new HoursDesk(root, deps);
}
