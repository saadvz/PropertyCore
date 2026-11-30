import type { InvoiceMatch, LineMatch } from "./invoices";
import { shortDollars } from "./texts";

/**
 * What the host is told about a vendor's invoice (#239), for the wording pass. Plain words. A camera can say someone
 * was there, never who, and nobody seen is weaker than someone seen, so the lines say so.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Tue, Nov 17" for a local YYYY-MM-DD. */
export function invoiceDay(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function lineProblem(line: LineMatch): string | undefined {
  const day = invoiceDay(line.date);
  const over = line.overCents !== undefined && line.expectedCents !== undefined ? ` It's billed at ${shortDollars(line.cents)}, ${shortDollars(line.overCents)} over the usual ${shortDollars(line.expectedCents)}.` : "";
  switch (line.status) {
    case "verified":
      return over && line.overCents !== undefined && line.expectedCents !== undefined ? `${day}: the visit checks out, but it's billed at ${shortDollars(line.cents)}, ${shortDollars(line.overCents)} over the usual ${shortDollars(line.expectedCents)}.` : undefined;
    case "own-word":
      return `${day}: only their own word backs it up.${over}`;
    case "not-seen":
      return `${day}: ${line.why}${over}`;
    case "cant-tell":
      return `${day}: ${line.why}${over}`;
    case "waiting":
      return `${day}: that day isn't over yet, so the visit can't be checked until tomorrow.`;
    case "no-visit":
      return `${day}: ${line.why}`;
    case "billed-before":
      return `${day}: ${line.why}`;
  }
}

/** The host's summary of one invoice: what checks out, and each billed date that doesn't, one sentence each. */
export function invoiceSummary(f: { proName: string; match: InvoiceMatch; cameraWords?: string }): string {
  const { match } = f;
  const ref = match.reference ? ` ${match.reference}` : "";
  const count = match.lines.length;
  const head = `${f.proName}'s invoice${ref} is ${shortDollars(match.totalCents)} for ${count} visit${count === 1 ? "" : "s"}.`;
  const verified = match.lines.filter((line) => line.status === "verified").length;
  const problems = match.lines.map(lineProblem).filter((text): text is string => Boolean(text));
  const adds = match.totalAdds ? "" : ` The lines add up to ${shortDollars(match.lines.reduce((sum, line) => sum + line.cents, 0))}, not the ${shortDollars(match.totalCents)} total.`;
  if (match.ready) return `${head} Every visit on it checks out${verified === count && f.cameraWords ? `, on ${f.cameraWords} or the lock` : ""}, at the usual price.`;
  const good = verified > 0 ? ` ${verified} of ${count} check out.` : "";
  return `${head}${good} ${problems.join(" ")}${adds}`.replace(/\s+/g, " ").trim();
}

/** The two-call question before the host's own record that they paid. */
export function invoicePaidQuestion(f: { proName: string; match: InvoiceMatch }): string {
  const { match } = f;
  const ref = match.reference ? ` ${match.reference}` : "";
  const unverified = match.lines.filter((line) => line.status !== "verified" || line.overCents !== undefined);
  const tail = unverified.length === 0 ? " Every visit on it checks out." : ` ${unverified.length} of its ${match.lines.length} visits ${unverified.length === 1 ? "doesn't" : "don't"} check out: ${unverified.map((line) => invoiceDay(line.date)).join(", ")}.`;
  return `Mark ${f.proName}'s invoice${ref} for ${shortDollars(match.totalCents)} as paid?${tail} I only keep your record of it: Fixer Core never pays anyone.`;
}
