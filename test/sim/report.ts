import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SimWorld, TimelineEntry, TimelineKind } from "./world";

/**
 * A simulation's timeline as a page a person can read: what happened, in the property's own time, day by day.
 * Every code value the simulation made is hidden first. Written only when SIM_REPORT_DIR names a folder, which
 * `npm run simulate` sets to sim-reports/ (not tracked).
 */

const LABEL: Record<TimelineKind, string> = {
  step: "Scenario",
  note: "Note",
  "text-out": "Text sent",
  "text-in": "Text received",
  tool: "Host's yes",
  "host-news": "Host is told",
  "lock-code": "On the lock",
  door: "At the door",
  camera: "Camera",
  wake: "Wake-up",
  calendar: "Calendar",
  log: "Service log",
};

export interface ReportInput {
  title: string;
  /** What the simulation set out to show, in a sentence or two. */
  about: string;
  /** What it found: one line per check, as the test asserted it. */
  found: string[];
  timeZone: string;
  /** Tables under "What it showed", like one row per night or per turnover. */
  tables?: { heading: string; columns: string[]; rows: string[][] }[];
  /** Kinds to leave out. Wake-ups and service log lines are left out unless asked for. */
  hide?: TimelineKind[];
}

const dayOf = (at: string, timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", month: "short", day: "numeric", year: "numeric" }).format(new Date(at));
const timeOf = (at: string, timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(at));

export function reportText(world: Pick<SimWorld, "timeline" | "redact">, input: ReportInput): string {
  const hide = new Set<TimelineKind>(input.hide ?? ["wake", "log"]);
  const lines: string[] = [`# ${input.title}`, "", input.about, "", "This is a simulation. The service ran on a made-up clock in a temporary folder, with fake texts, a fake lock and a fake camera. No real phone, lock, camera or hosted record was touched. Door codes are hidden.", "", "## What it showed", "", ...input.found.map((line) => `- ${line}`)];
  for (const table of input.tables ?? []) {
    lines.push("", `## ${table.heading}`, "", `| ${table.columns.join(" | ")} |`, `| ${table.columns.map(() => "---").join(" | ")} |`, ...table.rows.map((row) => `| ${row.map((cell) => world.redact(cell).replace(/\|/g, "/")).join(" | ")} |`));
  }
  lines.push("", "## What happened, in the property's time");
  let day = "";
  for (const entry of world.timeline.filter((item: TimelineEntry) => !hide.has(item.kind))) {
    const on = dayOf(entry.at, input.timeZone);
    if (on !== day) {
      day = on;
      lines.push("", `### ${day}`, "");
    }
    lines.push(`- ${timeOf(entry.at, input.timeZone)}. ${LABEL[entry.kind]}: ${world.redact(entry.text)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Writes the report when SIM_REPORT_DIR is set, and returns its text either way. */
export function writeReport(world: Pick<SimWorld, "timeline" | "redact">, name: string, input: ReportInput): string {
  const text = reportText(world, input);
  const dir = process.env.SIM_REPORT_DIR?.trim();
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), text);
  }
  return text;
}
