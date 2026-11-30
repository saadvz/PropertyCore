import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROW_KIND_SET, type RowKind } from "../src/hours-log/codes";
import { hoursDeskFor, type RuleChanges } from "../src/hours-log/desk";
import { buildMonth } from "../src/hours-log/month";
import { CURRENT_RULES, OWNER_KINDS, OWNER_RULES_VERSION, RULE_VERSIONS, type OwnerRules } from "../src/hours-log/ownerRules";
import { readRecords } from "../src/hours-log/sources";
import { readHours, writeHours } from "../src/hours-log/store";
import { handleHoursTool } from "../src/hours-log/tools";
import { fixer, octoberFolder, type Fixture } from "./hoursFixture";

/**
 * #238: "rows are derived and can be rebuilt if the owner-row rules change". Every month is rebuilt under
 * whichever version of the rules it's given; a month the host confirmed under an older version is rebuilt
 * under the new one, shows the host exactly what the change moved, loses none of the host's approvals, and
 * goes to the spreadsheet again in place of the old export. The later versions here are made up for the test:
 * the real rules wait on the tax professional, and nothing here says what counts toward any tax test.
 */

let open: Fixture | undefined;
afterEach(() => {
  open?.cleanup();
  open = undefined;
});

const OCTOBER_FINGERPRINT = "9a5c8afbed7a805ed31f49edc1b5095cd57e19f7002bd0b58905fc05b500129e";
const NOW = new Date("2026-11-03T15:00:00.000Z");
const V1 = RULE_VERSIONS[0]!;

const without = (kinds: ReadonlySet<RowKind>, ...out: RowKind[]) => new Set([...kinds].filter((kind) => !out.includes(kind)));
/** A made-up version 2: paying the cleaner is no longer the owner's. */
const V2: OwnerRules = { version: 2, ownerKinds: without(V1.ownerKinds, "pay-cleaner"), kindsOff: V1.kindsOff, what: "Paying the cleaner moved to Property Core's log." };
/** A made-up version 3 on top of it: approving a booking isn't the owner's either. */
const V3: OwnerRules = { version: 3, ownerKinds: without(V2.ownerKinds, "approve-booking"), kindsOff: V2.kindsOff, what: "Approving a pro's booking moved to Property Core's log." };
/** A made-up version 4: approving a booking is the owner's again. */
const V4: OwnerRules = { version: 4, ownerKinds: V2.ownerKinds, kindsOff: V2.kindsOff, what: "Approving a pro's booking is the owner's again." };

type Desk = ReturnType<typeof hoursDeskFor>;
const deskUnder = (root: string, rules: readonly OwnerRules[]) => hoursDeskFor(root, { now: () => NOW, rules });
const call = async (d: Desk, name: string, args: Record<string, unknown>) => (await handleHoursTool(d, name, args))!;

async function confirm(d: Desk, month = "2026-10") {
  const asked = await call(d, "review_hours", { month });
  const code = (asked.structured!.confirmation as { code: string }).code;
  const done = await call(d, "review_hours", { month, confirmation: code });
  expect(done.isError).toBe(false);
  return done;
}

async function exportAndStore(d: Desk, month = "2026-10") {
  const given = await call(d, "export_hours", { month });
  expect(given.isError).toBe(false);
  expect((await call(d, "export_hours", { month, stored: true })).isError).toBe(false);
  return given;
}

const ownerCells = (reply: { structured?: Record<string, unknown> }) => (reply.structured!.logs as { name: string; rows: string[][] }[]).find((log) => log.name === "Sam")!.rows.flat();

describe("the owner-row rules as versions", () => {
  it("run 1, 2, 3 with no gap, each says what it changed, and the last is the current rules", () => {
    RULE_VERSIONS.forEach((rules, i) => {
      expect(rules.version).toBe(i + 1);
      expect(rules.what.trim().length).toBeGreaterThan(0);
    });
    expect(CURRENT_RULES).toBe(RULE_VERSIONS.at(-1));
    expect(OWNER_RULES_VERSION).toBe(CURRENT_RULES.version);
    expect(OWNER_KINDS).toBe(CURRENT_RULES.ownerKinds);
  });

  it("a month rebuilds under a later version, and under version 1 again gives exactly the rows the host confirmed", () => {
    open = octoberFolder();
    const records = readRecords(open.root);
    const v1 = buildMonth(records, "2026-10", {}, { rules: V1 });
    const v2 = buildMonth(records, "2026-10", {}, { rules: V2 });
    expect(v1.fingerprint).toBe(OCTOBER_FINGERPRINT);
    expect(v2.fingerprint).not.toBe(OCTOBER_FINGERPRINT);
    expect(v2.rulesVersion).toBe(2);
    const pay = (rows: typeof v1.rows) => rows.find((row) => row.kind === "pay-cleaner")!;
    expect(pay(v1.rows)).toMatchObject({ log: "owner", participant: "Sam" });
    expect(pay(v2.rows)).toMatchObject({ log: "property-core", participant: "Property Core", hours: 0 });
    // Nothing else moved.
    const rest = (rows: typeof v1.rows) => rows.filter((row) => row.kind !== "pay-cleaner");
    expect(rest(v2.rows)).toEqual(rest(v1.rows));
    expect(buildMonth(records, "2026-10", {}, { rules: V1 }).fingerprint).toBe(OCTOBER_FINGERPRINT);
  });

  it("a kind a version leaves out gives no row in any log, and comes back when a later version takes it in", () => {
    open = octoberFolder();
    const records = readRecords(open.root);
    const off: OwnerRules = { version: 2, ownerKinds: V1.ownerKinds, kindsOff: new Set<RowKind>(["approve-order"]), what: "Supply approvals are left out." };
    expect(buildMonth(records, "2026-10", {}, { rules: off }).rows.some((row) => row.kind === "approve-order")).toBe(false);
    expect(buildMonth(records, "2026-10", {}, { rules: V1 }).rows.some((row) => row.kind === "approve-order")).toBe(true);
  });
});

describe("a confirmed month after the rules change", () => {
  it("is rebuilt, says what the change moved row by row, and asks the host to confirm again", async () => {
    open = octoberFolder();
    await confirm(deskUnder(open.root, [V1]));
    const d = deskUnder(open.root, [V1, V2]);
    const review = await call(d, "review_hours", { month: "2026-10" });
    expect(review.structured!.confirmed).toMatchObject({ rulesVersion: 1, stillMatches: false });
    expect(review.structured!.rulesVersion).toBe(2);
    const changes = review.structured!.changes as RuleChanges;
    expect(changes).toMatchObject({ confirmedUnder: 1, builtUnder: 2, what: [V2.what], added: [], removed: [], recordsChanged: false });
    expect(changes.changed).toEqual([
      expect.objectContaining({ date: "2026-10-05", task: "Paid the cleaner $90.00 for the 2026-10-04 cleaning (Venmo)", was: { who: "Sam" }, now: { who: "Property Core" } }),
    ]);
    const needs = review.structured!.needs as string[];
    expect(needs[0]).toBe(`The owner-row rules changed since the host confirmed October 2026 (version 1 to 2: ${V2.what}), so the month was rebuilt under the new rules. The change itself: 1 row changed. Show the host each one from changes. Confirm the month again before it exports.`);
    // The old confirmation doesn't export the rebuilt rows.
    expect((await call(d, "export_hours", { month: "2026-10" })).isError).toBe(true);
    await confirm(d);
    expect(readHours(open.root).months["2026-10"]).toMatchObject({ rulesVersion: 2 });
    const given = await exportAndStore(d);
    expect(ownerCells(given).some((cell) => cell.startsWith("Paid the cleaner"))).toBe(false);
  });

  it("says when the records moved since the confirm as well as the rules", async () => {
    open = octoberFolder();
    await confirm(deskUnder(open.root, [V1]));
    // The gutter job's cost the host typed is gone from the record since.
    open.write("fixer.json", { ...fixer, jobs: [fixer.jobs[0], { ...fixer.jobs[1], cost: undefined }] });
    const review = await call(deskUnder(open.root, [V1, V2]), "review_hours", { month: "2026-10" });
    const changes = review.structured!.changes as RuleChanges;
    expect(changes.recordsChanged).toBe(true);
    // The diff is the rule change alone: the cost row is gone from both builds, so it isn't in it.
    expect(changes.changed.map((row) => row.task)).toEqual(["Paid the cleaner $90.00 for the 2026-10-04 cleaning (Venmo)"]);
    expect(changes.removed).toEqual([]);
    expect((review.structured!.needs as string[])[0]).toContain("The records changed since the confirm as well.");
  });

  it("a rule change that moves no row in this month still asks for a new confirm, and says so", async () => {
    open = octoberFolder();
    await confirm(deskUnder(open.root, [V1]));
    const quiet: OwnerRules = { ...V1, version: 2, what: "Wording only." };
    const d = deskUnder(open.root, [V1, quiet]);
    const review = await call(d, "review_hours", { month: "2026-10" });
    expect((review.structured!.changes as RuleChanges)).toMatchObject({ added: [], removed: [], changed: [] });
    expect((review.structured!.needs as string[])[0]).toContain("The change itself moved no row in this month.");
    expect((await call(d, "export_hours", { month: "2026-10" })).isError).toBe(true);
  });

  it("a month already in the spreadsheet is written again in place of the old export, never beside it", async () => {
    open = octoberFolder();
    const v1 = deskUnder(open.root, [V1]);
    await confirm(v1);
    await exportAndStore(v1);
    const firstExport = readHours(open.root).months["2026-10"]!.exportedAt!;
    const d = deskUnder(open.root, [V1, V2]);
    const review = await call(d, "review_hours", { month: "2026-10" });
    expect((review.structured!.needs as string[])[0]).toContain("It's already in the host's spreadsheet, written 2026-11-03: the next export replaces that month there.");
    await confirm(d);
    const mark = readHours(open.root).months["2026-10"]!;
    expect(mark.exportedAt).toBeUndefined();
    expect(mark.writtenBefore).toEqual([firstExport]);
    const given = await call(d, "export_hours", { month: "2026-10" });
    expect(given.structured!.replaces).toEqual({ writtenAt: firstExport });
    expect(given.structured!.next).toMatch(/^This month is already in the host's spreadsheet from an earlier export \(.+\)\. Replace that month's rows in each tab with these, so no row is there twice and none of the old ones stay\. /);
    expect((await call(d, "export_hours", { month: "2026-10", stored: true })).isError).toBe(false);
    expect(readHours(open.root).months["2026-10"]).toMatchObject({ exportedAt: NOW.toISOString(), writtenBefore: [firstExport] });
  });

  it("keeps every approval of the host's through rule changes, even one whose record was replaced since", async () => {
    open = octoberFolder();
    await confirm(deskUnder(open.root, [V1]));
    // The plumber's booking was moved since: its record lost the host's yes.
    open.write("fixer.json", { ...fixer, jobs: [{ ...fixer.jobs[0], booking: { ...fixer.jobs[0]!.booking, hostYes: undefined } }, fixer.jobs[1]] });
    // Version 3 takes approving a booking out of the owner's log, and the host confirms the month under it.
    const v3 = deskUnder(open.root, [V1, V2, V3]);
    await confirm(v3);
    expect(readHours(open.root).months["2026-10"]!.ownerFacts!.some((fact) => fact.kind === "approve-booking")).toBe(true);
    // Version 4 puts it back: the host's approval is still there to come back.
    const v4 = deskUnder(open.root, [V1, V2, V3, V4]);
    const review = await call(v4, "review_hours", { month: "2026-10" });
    expect((review.structured!.changes as RuleChanges).changed).toEqual([
      expect.objectContaining({ task: "Approved Drip Plumbing's booking for the plumbing repair: Kitchen sink leaks", was: expect.objectContaining({ who: "Property Core" }), now: expect.objectContaining({ who: "Sam" }) }),
    ]);
    await confirm(v4);
    const given = await exportAndStore(v4);
    expect(ownerCells(given).some((cell) => cell.startsWith("Approved Drip Plumbing's booking"))).toBe(true);
  });

  it("a month confirmed before #18 keeps its old row kinds only until the rules change, then has every kind", async () => {
    open = octoberFolder();
    const v1 = deskUnder(open.root, [V1]);
    await confirm(v1);
    // As #258 left it: no kind set, so it's built with the kinds before #18.
    const file = readHours(open.root);
    const { kindSet: _set, ...before } = file.months["2026-10"]!;
    writeHours(open.root, { ...file, months: { "2026-10": before } });
    // The host approved a guest reply in October, recorded since.
    mkdirSync(open.root, { recursive: true });
    appendFileSync(join(open.root, "guest-messages.jsonl"), `${JSON.stringify({ at: "2026-10-20T12:00:00.000Z", id: "gm_aaaaaaaaaaaa", event: "reply-approved", reply: "Welcome!" })}\n`);
    const tasks = async (d: Desk) => ((await call(d, "review_hours", { month: "2026-10" })).structured!.logs as { rows: { task: string }[] }[]).flatMap((log) => log.rows.map((row) => row.task));
    expect((await tasks(v1)).some((task) => task.toLowerCase().includes("guest"))).toBe(false);
    const v2 = deskUnder(open.root, [V1, V2]);
    expect((await tasks(v2)).some((task) => task.toLowerCase().includes("guest"))).toBe(true);
    await confirm(v2);
    expect(readHours(open.root).months["2026-10"]!.kindSet).toBe(ROW_KIND_SET);
  });

  it("never keeps rows in hours.json: the confirmation is a fingerprint, and the host's facts as the records gave them", async () => {
    open = octoberFolder();
    await confirm(deskUnder(open.root, [V1]));
    const saved = JSON.stringify(readHours(open.root));
    expect(saved).not.toContain("Turnover cleaning");
    const mark = readHours(open.root).months["2026-10"]!;
    expect(mark.ownerFacts!.every((fact) => fact.actor === "host")).toBe(true);
  });
});
