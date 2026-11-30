import type { RowKind } from "./codes";
import type { RowFact } from "./fact";

/**
 * Which rows are the owner's (#238). Owner rows record only what the owner did: reviewing, approving,
 * handling a flag, being on site. The system never writes owner time for work it did itself.
 *
 * A tax professional is still to review how owner rows are written, so this file is the one place those
 * rules live. Rows are rebuilt on every read, so a change here rebuilds every month, and a month confirmed
 * under an older version is reviewed again before it exports.
 *
 * To change the rules: leave every earlier entry in RULE_VERSIONS as it is, and add a new one with the next
 * version, its owner kinds, its kinds left out, and one plain sentence on what changed. A month confirmed
 * under an older version is then rebuilt under both, so the host's review shows exactly which rows the
 * change added, removed or changed. A test checks the versions run 1, 2, 3 and the last is the current one.
 */

/**
 * The owner-row rules as one value, so every month can be rebuilt under any version of them (#238): the
 * builder takes the rules it's given and keeps nothing from an older version. The service only ever uses
 * CURRENT_RULES; tests build months under made-up later versions to prove a rule change rebuilds them.
 */
export interface OwnerRules {
  version: number;
  /** The row kinds only the host does. */
  ownerKinds: ReadonlySet<RowKind>;
  /** Row kinds left out of every log. */
  kindsOff: ReadonlySet<RowKind>;
  /** What this version changed, in one plain sentence for the host's review. */
  what: string;
}

/** Version 1: the things only the host does, in chat or in person. */
const V1_OWNER_KINDS: ReadonlySet<RowKind> = new Set<RowKind>([
  "confirm-times",
  "pay-cleaner",
  "approve-repair",
  "approve-booking",
  "approve-price",
  "pick-quote",
  "reschedule-repair",
  "record-cost",
  "confirm-repair",
  "approve-order",
  "place-order",
  "owner-on-site",
  // The host's own steps in the newer features (#18), each from that feature's record of the host's yes.
  "approve-text",
  "approve-guest-reply",
  "allow-late-checkout",
  "house-facts",
  "house-rules",
  "lock-setup",
  "standing-code",
  "guest-codes",
  "expected-visit",
  "approve-booking-email",
  "save-upkeep",
  "setup",
]);

/**
 * Version 1: row kinds the hours log leaves out entirely: no row in any log. Whether setup and onboarding time
 * (turning a flow on, Activate) counts toward the owner's hours is a tax question still open with Saad, so
 * "setup" is one switch here. Leaving it out is a new version of the rules, not an edit to this one.
 */
const V1_KINDS_OFF: ReadonlySet<RowKind> = new Set<RowKind>([]);

/** Every version of the rules, oldest first. Never edit an earlier one: add the next. The last is the current rules. */
export const RULE_VERSIONS: readonly OwnerRules[] = [{ version: 1, ownerKinds: V1_OWNER_KINDS, kindsOff: V1_KINDS_OFF, what: "The first owner-row rules." }];

export const CURRENT_RULES: OwnerRules = RULE_VERSIONS[RULE_VERSIONS.length - 1]!;
export const OWNER_RULES_VERSION = CURRENT_RULES.version;
/** The current rules' owner kinds and the kinds they leave out. */
export const OWNER_KINDS = CURRENT_RULES.ownerKinds;
export const KINDS_OFF = CURRENT_RULES.kindsOff;

/** One version of the rules from a history, or undefined when it isn't there. */
export function rulesAt(history: readonly OwnerRules[], version: number): OwnerRules | undefined {
  return history.find((rules) => rules.version === version);
}

/** What changed in the rules after `from`, up to and including `to`, in plain words. */
export function changesSince(history: readonly OwnerRules[], from: number, to: number): string[] {
  return history.filter((rules) => rules.version > from && rules.version <= to).map((rules) => rules.what);
}

/** True when a fact may stay in the owner's log: the host did it, and it's one of the owner's kinds. */
export function ownerMay(fact: RowFact, rules: OwnerRules = CURRENT_RULES): boolean {
  return fact.actor === "host" && rules.ownerKinds.has(fact.kind);
}

/**
 * Where a fact really goes. Whatever a source says, nothing the host didn't do stays in the owner's log:
 * it moves to Property Core's own log, at no hours. A host action always goes in the owner's log.
 */
export function routeFact(fact: RowFact, rules: OwnerRules = CURRENT_RULES): RowFact {
  if (fact.log === "owner" && !ownerMay(fact, rules)) return { ...fact, log: "property-core", participant: "Property Core", timing: "system" };
  if (fact.log !== "owner" && ownerMay(fact, rules)) return { ...fact, log: "owner", participant: "", timing: fact.timing === "system" ? "rule" : fact.timing };
  return fact;
}
