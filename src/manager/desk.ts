import { join } from "node:path";
import { zonedParts } from "../core/timezone";
import { addCalendarDays } from "../hub/calendar";
import { readHubFile } from "../hub/store";
import { readRecords } from "../hours-log/sources";
import { managerRecordsOf } from "../hours-log/managerSources";
import { ConfirmationBook } from "../operator/confirmations";
import type { OversightDesk } from "../oversight/desk";
import { buildVisits } from "../visits/derive";
import { visitLogFor } from "../visits/store";
import { crewOf, doorEntries } from "./crew";
import { URGENT_HOURS } from "./sensors";
import { parseStandard, standardWords } from "./standard";
import { ManagerFileError, readManager, standardOf, writeManager } from "./store";
import { checkTurnover, summarize, type TurnoverCheck } from "./turnover";

/**
 * One property's house manager desk (#240): the turnover checks over a span of days, the host's turnover standard,
 * and urgent visits to an empty house. Reading sends nothing. An urgent visit is an expected visit (oversight.json)
 * with the local person's own door code for the next hours, made only after the host's yes.
 */

export interface ManagerReply {
  text: string;
  structured?: Record<string, unknown>;
  isError: boolean;
}

export interface ManagerDeps {
  now(): Date;
  /** The account has cameras on, so visit records read camera sightings beside DONE. */
  cameras?(): boolean;
  /** The property's expected-visit desk, for an urgent visit. */
  oversight?(): OversightDesk | undefined;
}

const APPROVAL_MS = 10 * 60_000;
/** A quarter: the default span of the turnover checks. */
export const QUARTER_DAYS = 91;
const MAX_SPAN_DAYS = 400;

const ok = (structured: Record<string, unknown>): ManagerReply => ({ text: JSON.stringify(structured), structured, isError: false });
const fail = (text: string): ManagerReply => ({ text, isError: true });
const isDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const pad = (n: number) => String(n).padStart(2, "0");

export class ManagerDesk {
  private readonly approvals: ConfirmationBook;

  constructor(
    private readonly root: string,
    private readonly deps: ManagerDeps,
  ) {
    this.approvals = new ConfirmationBook(APPROVAL_MS, () => this.deps.now().getTime(), { file: join(root, "manager-approvals.json") });
  }

  private timeZone(): string | undefined {
    try {
      return readHubFile(this.root)?.property.timeZone || undefined;
    } catch {
      return undefined;
    }
  }

  private today(timeZone: string): string {
    const d = zonedParts(this.deps.now(), timeZone);
    return `${d.year}-${pad(d.month)}-${pad(d.day)}`;
  }

  private guarded(run: () => ManagerReply): ManagerReply {
    try {
      return run();
    } catch (error) {
      if (error instanceof ManagerFileError) return fail(error.message);
      throw error;
    }
  }

  /** Every cleaning whose window starts from `from` to `to` (local days), checked against the standard. */
  checks(from: string, to: string): TurnoverCheck[] {
    const timeZone = this.timeZone();
    if (!timeZone) return [];
    const log = visitLogFor(this.root, this.deps.now);
    const events = log.read();
    const now = this.deps.now();
    const visits = buildVisits(events, { timeZone, codeNames: log.codeNames(), now, cameras: this.deps.cameras?.() === true }).visits;
    const entries = doorEntries(events, crewOf(this.root));
    const standard = standardOf(readManager(this.root));
    const jobs = readRecords(this.root).cleaningJobs as { id: string; photos?: unknown }[];
    const photosOf = (jobId: string) => {
      const n = jobs.find((job) => job.id === jobId)?.photos;
      return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
    };
    return visits
      .filter((visit) => visit.kind === "cleaning")
      .flatMap((visit) => {
        const check = checkTurnover({ visit, entries, photos: photosOf(visit.id.split(":")[1] ?? ""), standard, timeZone, now });
        return check && check.date >= from && check.date <= to ? [check] : [];
      })
      .sort((a, b) => Date.parse(a.window.from) - Date.parse(b.window.from));
  }

  /** turnover_checks: the last quarter by default, each turnover with its crew, time on site, and each rule met or not. */
  turnoverChecks(input: { from?: unknown; to?: unknown }): ManagerReply {
    return this.guarded(() => {
      const timeZone = this.timeZone();
      if (!timeZone) return fail("The property has no time zone yet, so its days can't be told apart. Set the property's time zone first.");
      const today = this.today(timeZone);
      if (input.from !== undefined && !isDate(input.from)) return fail("Give from as YYYY-MM-DD.");
      if (input.to !== undefined && !isDate(input.to)) return fail("Give to as YYYY-MM-DD.");
      const to = (input.to as string | undefined) ?? today;
      const from = (input.from as string | undefined) ?? addCalendarDays(to, -(QUARTER_DAYS - 1));
      if (from > to) return fail("from is after to.");
      if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > MAX_SPAN_DAYS * 86_400_000) return fail(`Ask for at most ${MAX_SPAN_DAYS} days at a time.`);
      const checks = this.checks(from, to);
      const standard = standardOf(readManager(this.root));
      const crew = crewOf(this.root).filter((member) => !member.removedAt);
      return ok({
        from,
        to,
        standard: { ...standard, words: standardWords(standard) },
        crew: crew.map((member) => ({ id: member.id, name: member.name, role: member.role })),
        summary: summarize(checks),
        turnovers: checks,
        next:
          crew.length === 0
            ? "No manager or crew have their own codes here yet, so entries can't be logged to named people. Give each one a standing code with add_standing_code, role manager or crew."
            : "Nothing is sent to anyone from here. Tell the host about missed turnovers in plain words, with what each one missed.",
      });
    });
  }

  /** turnover_standard: the standard in use; with `standard`, a read-back and a confirmation code; with the code, saved. */
  turnoverStandard(input: { standard?: unknown; confirmation?: unknown }): ManagerReply {
    return this.guarded(() => {
      const file = readManager(this.root);
      const current = standardOf(file);
      if (input.standard === undefined) return ok({ standard: current, words: standardWords(current), madeUp: !file.standard, next: file.standard ? "This is the host's own standard." : "This is the made-up standard, standing in until the host gives the real one from their management agreement." });
      const parsed = parseStandard(input.standard, current);
      if (!parsed.ok) return fail(parsed.reason);
      const question = `Check every turnover against "${parsed.standard.name}": ${standardWords(parsed.standard).join(" ")}`;
      const fingerprint = JSON.stringify(parsed.standard);
      const code = typeof input.confirmation === "string" && input.confirmation ? input.confirmation : undefined;
      if (!code) return ok({ saved: false, standard: parsed.standard, question, confirmation: this.approvals.issue("turnover-standard", "manager", fingerprint, question), next: `Ask the host: "${question}" Call again with the same standard and the confirmation code only after their yes.` });
      try {
        this.approvals.redeem(code, "turnover-standard", "manager", fingerprint);
      } catch {
        return fail("That approval has expired or doesn't match. Ask the host again.");
      }
      writeManager(this.root, { ...readManager(this.root), standard: parsed.standard, standardSavedAt: this.deps.now().toISOString() });
      return ok({ saved: true, standard: parsed.standard, next: "Saved. Every turnover is checked against it from now on, past ones too: the checks are rebuilt from the same records." });
    });
  }

  /**
   * urgent_visit: someone local gets their own door code for the next hours, as an expected visit the host arranged.
   * Two calls through the expected-visit desk's own question and confirmation. The visit is checked the same day like
   * any other, and its entry goes in the hours log.
   */
  urgentVisit(input: { who?: unknown; phone?: unknown; hours?: unknown; reason?: unknown; confirmation?: unknown }): ManagerReply {
    return this.guarded(() => {
      const oversight = this.deps.oversight?.();
      if (!oversight) return fail("Urgent visits need expected visits and connected locks on for this account.");
      const timeZone = this.timeZone();
      if (!timeZone) return fail("The property has no time zone yet. Set the property's time zone first.");
      const hours = input.hours === undefined ? URGENT_HOURS : input.hours;
      if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 6) return fail("hours is a whole number from 1 to 6.");
      let reason: string | undefined;
      if (input.reason !== undefined) {
        reason = typeof input.reason === "string" ? input.reason.trim().slice(0, 120) : "";
        if (!reason || /\d(?:[\s.\-_/]*\d){3,}/.test(reason)) return fail("Give the reason in a few words, with no long numbers, like Hall thermostat too cold.");
      }
      if (typeof input.phone !== "string" || !input.phone.trim()) return fail("Ask the host for the person's mobile, with its country code: the code goes to them.");
      const now = this.deps.now();
      const local = zonedParts(now, timeZone);
      const start = local.hour * 60 + Math.floor(local.minute / 5) * 5;
      const end = Math.min(start + hours * 60, 23 * 60 + 59);
      if (end - start < 30) return fail("It's too close to midnight for a visit today. Save it for tomorrow with add_expected_visit.");
      const clock = (minutes: number) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
      const reply = oversight.addVisit({
        who: input.who,
        date: this.today(timeZone),
        from: clock(start),
        to: clock(end),
        note: reason ? `Urgent: ${reason}` : "Urgent visit",
        phone: input.phone,
        confirmedVia: "host-arranged",
        ...(typeof input.confirmation === "string" ? { confirmation: input.confirmation } : {}),
      });
      if (reply.isError || !reply.structured || reply.structured.saved !== true) return { text: reply.text, ...(reply.structured ? { structured: reply.structured } : {}), isError: reply.isError };
      const visit = reply.structured.visit as { id?: unknown } | undefined;
      if (typeof visit?.id === "string") {
        const file = readManager(this.root);
        writeManager(this.root, { ...file, urgent: [...(file.urgent ?? []), { visitId: visit.id, savedAt: now.toISOString(), ...(reason ? { reason } : {}) }] });
      }
      return ok({ ...reply.structured, urgent: true, next: `${String(reply.structured.next ?? "Saved.")} Their entry and time on site go in the hours log.` });
    });
  }

  /** The urgent visits with their entries and time on site, newest first. */
  urgentVisits(): ManagerReply {
    return this.guarded(() => {
      const records = managerRecordsOf(this.root);
      const visits = (records?.urgent ?? []).map((visit) => ({
        visitId: visit.visitId,
        who: visit.who,
        ...(visit.reason ? { reason: visit.reason } : {}),
        entries: visit.entries.map((entry) => ({ ...entry, ...(entry.until ? { minutes: Math.round((Date.parse(entry.until) - Date.parse(entry.at)) / 60_000) } : {}) })),
      }));
      return ok({ urgent: visits.reverse(), next: "Nothing is sent to anyone from here." });
    });
  }
}

export function managerDeskFor(root: string, deps: ManagerDeps): ManagerDesk {
  return new ManagerDesk(root, deps);
}
