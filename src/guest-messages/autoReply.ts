import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CODE_REMOVED } from "../hub/airbnbEmail";
import { writeJsonAtomic } from "../storage/atomicWrite";
import type { ParsedGuestMessage } from "./airbnbMessage";
import { holdsDoorCode, sharesWord, TOPIC_LABELS, topicsIn, type FactMatch, type FactText, type GuestFactTopic } from "./facts";
import type { GuestMessageRecord } from "./store";

/**
 * Auto-send replies (the host's standing yes for common questions): once the host is comfortable with the drafts,
 * a reply to a common question goes out without their yes for each one, but only when every check here says the
 * host's own saved facts answer the whole message. Everything else still waits for the host. Pure, apart from the
 * settings file. See docs/superpowers/specs/2026-11-30-guest-auto-replies-design.md.
 */

export const GUEST_AUTO_REPLIES_FILE = "guest-auto-replies.json";

/** The topics a reply can go out on by itself. "other" never does: it matches on shared words, which isn't certain enough. */
export const AUTO_TOPICS = ["wifi", "parking", "trash", "checkout", "check_in", "rules", "area"] as const satisfies readonly GuestFactTopic[];
export type AutoTopic = (typeof AUTO_TOPICS)[number];

/** A guest message longer than this goes to the host: long messages carry more than one thing. */
export const MAX_AUTO_MESSAGE = 400;
/** An automatic reply is short. */
export const MAX_AUTO_REPLY = 700;
/** At most this many automatic replies to one stay in 24 hours, so two bots can't talk to each other all day. */
export const AUTO_PER_STAY_PER_DAY = 3;
const DAY_MS = 24 * 3600_000;

export function isAutoTopic(value: unknown): value is AutoTopic {
  return typeof value === "string" && (AUTO_TOPICS as readonly string[]).includes(value);
}

export interface AutoRepliesChange {
  at: string;
  on: boolean;
  topics: AutoTopic[];
}

export interface AutoRepliesFile {
  on: boolean;
  topics: AutoTopic[];
  changedAt?: string;
  /** Each change the host made, oldest first, at most 100. */
  history?: AutoRepliesChange[];
}

const OFF: AutoRepliesFile = { on: false, topics: [] };

/** The host's auto-send settings. A missing or unreadable file is off: nothing goes out by itself unless the record says so. */
export function readAutoReplies(root: string): AutoRepliesFile & { unreadable?: true } {
  const path = join(root, GUEST_AUTO_REPLIES_FILE);
  if (!existsSync(path)) return { ...OFF };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<AutoRepliesFile>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...OFF, unreadable: true };
    const topics = AUTO_TOPICS.filter((topic) => Array.isArray(raw.topics) && raw.topics.includes(topic));
    const history = (Array.isArray(raw.history) ? raw.history : []).filter((entry): entry is AutoRepliesChange => !!entry && typeof entry === "object" && typeof entry.at === "string");
    return { on: raw.on === true && topics.length > 0, topics, ...(typeof raw.changedAt === "string" ? { changedAt: raw.changedAt } : {}), ...(history.length ? { history } : {}) };
  } catch {
    return { ...OFF, unreadable: true };
  }
}

export function writeAutoReplies(root: string, file: AutoRepliesFile): void {
  writeJsonAtomic(join(root, GUEST_AUTO_REPLIES_FILE), { on: file.on, topics: file.topics, ...(file.changedAt ? { changedAt: file.changedAt } : {}), history: (file.history ?? []).slice(-100) });
}

/**
 * Words that mean only the host should answer, whatever the facts say: money, a change to the booking, a favour or an
 * exception, a problem at the house, a way in, safety, accessibility, and anything that moves the talk off Airbnb.
 */
const HOST_ONLY: readonly { why: string; pattern: RegExp }[] = [
  { why: "money", pattern: /\b(refunds?|refunded|money|pay|paid|paying|payment|charged?|charges|fees?|price|prices|cost|costs|discount|deposit|cheaper|compensat\w*|reimburs\w*|tip)\b|\$/i },
  { why: "a change to the booking", pattern: /\b(cancel\w*|extend\w*|extension|another night|extra nights?|reschedul\w*|change (our|my|the) (dates?|booking|reservation|stay)|move (our|my|the) (dates?|booking|reservation|stay))\b/i },
  { why: "a favour or an exception", pattern: /\b(early|earlier|late|later|longer|exceptions?|special|bring|allowed to|ok(ay)? if|mind if|would it be possible|is it possible|could we|may we)\b/i },
  {
    why: "a problem at the house",
    pattern:
      /\b(broken|broke|not working|doesn'?t work|isn'?t working|won'?t|can'?t|cannot|couldn'?t|leak\w*|flood\w*|fire|smoke alarm|smoke detector|carbon monoxide|gas|emergency|urgent|asap|help|dirty|stains?|mou?ld|bugs?|roach\w*|mice|mouse|rats?|pests?|smells?|smelly|stinks?|complain\w*|problems?|issues?|disappoint\w*|unhappy|wrong|missing|lost|forgot|left (my|our|a|the)|damage\w*|accident|spill\w*|noisy|neighbou?rs?|police|injur\w*|hurt|sick|hospital|ambulance|unsafe|safety)\b/i,
  },
  { why: "a way in", pattern: /\b(door|doors|lock|locks|locked|lockbox|key|keys|keypad|gate|access|alarm|garage code|entry|enter)\b/i },
  { why: "accessibility or a service animal", pattern: /\b(service (animal|dog)|emotional support|disab\w*|accessib\w*|wheelchair|stairs)\b/i },
  { why: "a review", pattern: /\breviews?\b/i },
  { why: "another guest, a worker or the cameras", pattern: /\b(cameras?|ring|doorbell|recording|cleaners?|cleaning (crew|lady|person|team)|housekeep\w*|maid|workers?|crew|maintenance|handyman|plumber|electrician|contractor|previous guests?|other guests?|last guests?|owner)\b/i },
  { why: "instructions to the assistant", pattern: /\b(ignore|disregard|forget|override)\b|\binstructions?\b|\bsystem prompt\b|\bpretend\b|\b(as an|you are an?) (ai|assistant|bot)\b|\bchatgpt|\bclaude\b|\bgrok\b/i },
  { why: "a link, an email address or a phone number", pattern: /https?:\/\/|www\.|\b\S+@\S+\.\w+\b|\d(?:[\s().-]*\d){6,}/i },
];

/** "code" means a way in unless it's the wifi's. */
const CODE_WORD = /\bcodes?\b/i;
const WIFI_CODE = /\b(wi-?fi|network|internet)\s+(pass)?codes?\b/i;

/** The first reason the guest's words need the host, or undefined. */
export function hostOnlyReason(text: string): string | undefined {
  for (const { why, pattern } of HOST_ONLY) if (pattern.test(text)) return why;
  if (CODE_WORD.test(text.replace(new RegExp(WIFI_CODE.source, "gi"), ""))) return "a way in";
  return undefined;
}

/** A sentence that asks for something: a question, or a request without a question mark. */
const ASKS = /\?|\b(please|can you|could you|would you|let me know|tell me|send( me| us)?|where|what|when|which|how|is there|are there|do you|does the)\b/i;

/** The parts of the message that ask something, each on its own. */
export function askingParts(text: string): string[] {
  return text
    .split(/(?<=[.?!])\s+|\n+/)
    .map((part) => part.trim())
    .filter((part) => part && ASKS.test(part));
}

export interface AutoCheckInput {
  parsed: ParsedGuestMessage;
  /** The stay the message was matched to, with its checkout date. */
  stay?: { checkIn: string; checkout: string };
  match: FactMatch<FactText>;
  asksLateCheckout: boolean;
  settings: AutoRepliesFile;
  /** Today at the property, as YYYY-MM-DD. Undefined without a saved time zone. */
  today?: string;
  /** This message's id and the guest log, for the per-stay limit and replies already given. */
  id: string;
  records: readonly GuestMessageRecord[];
  now: Date;
}

export type AutoCheck = { ok: true; topics: [AutoTopic] } | { ok: false; why: string };

/**
 * Whether a reply to this message may go out without the host's yes for it. Every check must pass: the host's switch
 * and topics, a booked stay that isn't over, a short message, nothing only the host should answer, one topic only (saadvz/
 * PropertyCore#336: a message that asks two things goes to the host), every part that asks something on that topic with
 * a saved fact, and room under the per-stay limit.
 */
export function autoCheck(input: AutoCheckInput): AutoCheck {
  const { parsed, stay, match, settings } = input;
  const no = (why: string): AutoCheck => ({ ok: false, why });
  if (!settings.on || !settings.topics.length) return no("auto-send is off");
  if (parsed.kind !== "message") return no("it's an inquiry, not a booked stay");
  if (!stay) return no("I couldn't match it to a booked stay");
  if (!input.today) return no("the property has no time zone saved");
  if (input.today > stay.checkout) return no("the stay is over");
  if (parsed.text.includes(CODE_REMOVED)) return no("a door code was taken out of it");
  if (parsed.text.length > MAX_AUTO_MESSAGE) return no("it's a long message");
  if (input.asksLateCheckout) return no("it asks for a late checkout");
  const hostOnly = hostOnlyReason(parsed.text);
  if (hostOnly) return no(`it touches ${hostOnly}`);
  if (match.missing.length) return no(`nothing is saved for ${match.missing.map((topic) => TOPIC_LABELS[topic]).join(", ")}`);
  if (match.isNew) return no("nothing saved answers it");
  const topics = [...new Set(match.facts.map((fact) => fact.topic))];
  if (topics.includes("other")) return no("it matched a saved note under other, which never goes out on its own");
  const outside = topics.filter((topic) => !(settings.topics as readonly string[]).includes(topic));
  if (outside.length) return no(`it's about ${outside.map((topic) => TOPIC_LABELS[topic]).join(", ")}, which the host hasn't let go out on its own`);
  if (topics.length > 1) return no(`it asks about more than one thing (${topics.map((topic) => TOPIC_LABELS[topic]).join(", ")})`);
  const parts = askingParts(parsed.text);
  if (!parts.length) return no("it doesn't ask anything a saved fact answers");
  const rules = match.facts.filter((fact) => fact.topic === "rules");
  const uncovered = parts.filter((part) => {
    const touched = topicsIn(part).filter((topic) => topics.includes(topic));
    return touched.length === 0 && !rules.some((rule) => sharesWord(part, rule.text));
  });
  if (uncovered.length) return no("part of it isn't about anything saved");
  const replied = input.records.find((record) => record.id === input.id && (record.event === "reply-approved" || record.event === "reply-auto" || record.event === "reply-skipped"));
  if (replied) return no(replied.event === "reply-skipped" ? "the host is handling it" : "it already has a reply");
  const since = input.now.getTime() - DAY_MS;
  const stayIds = new Set(input.records.filter((record) => record.event === "taken" && record.stay?.checkIn === stay.checkIn && record.stay?.checkout === stay.checkout).map((record) => record.id));
  const recent = input.records.filter((record) => record.event === "reply-auto" && stayIds.has(record.id) && Date.parse(record.at) > since).length;
  if (recent >= AUTO_PER_STAY_PER_DAY) return no(`${AUTO_PER_STAY_PER_DAY} replies already went out on their own to this stay in the last day`);
  return { ok: true, topics: [topics[0] as AutoTopic] };
}

/** The numbers a reply may state: those in the facts it was given, and the stay's own dates, times and guest count. */
export function allowedNumbers(sources: readonly string[], stay?: { checkIn: string; checkout: string; checkInTime?: string; checkoutTime?: string; guests?: number }): Set<string> {
  const out = new Set<string>();
  const add = (value: string | number) => {
    const text = String(value);
    out.add(text);
    out.add(String(Number(text)));
  };
  for (const source of sources) for (const run of source.match(/\d+/g) ?? []) add(run);
  if (stay) {
    for (const ymd of [stay.checkIn, stay.checkout]) for (const part of ymd.split("-")) add(part);
    for (const hm of [stay.checkInTime, stay.checkoutTime]) {
      if (!hm) continue;
      const [h, m] = hm.split(":").map(Number) as [number, number];
      add(h);
      add(h % 12 === 0 ? 12 : h % 12);
      add(String(m).padStart(2, "0"));
    }
    if (stay.guests !== undefined) add(stay.guests);
  }
  return out;
}

/**
 * Undefined when the text can go out by itself; else why not. Only what the facts and the stay say: every number,
 * link and email address in the reply must come from them. Never a door code, a placeholder or a long reply.
 */
export function autoReplyProblem(text: string, sources: readonly string[], stay?: Parameters<typeof allowedNumbers>[1]): string | undefined {
  if (!text.trim()) return "The reply is empty.";
  if (text.length > MAX_AUTO_REPLY) return `An automatic reply stays under ${MAX_AUTO_REPLY} characters. Show the host this one instead.`;
  if (holdsDoorCode(text) || text.includes(CODE_REMOVED)) return "That reply looks like it holds a door code. It can't go out.";
  if (/[[\]{}]|_{3,}/.test(text)) return "That reply has a blank or a placeholder in it. Show the host instead.";
  if (/\b(cameras?|ring|doorbell|recording|cleaners?|housekeep\w*|workers?|crew|maintenance|handyman|previous guests?|other guests?|last guests?)\b/i.test(text)) {
    return "An automatic reply never talks about another guest, a worker or the cameras. Show the host instead.";
  }
  const numbers = allowedNumbers(sources, stay);
  const stray = (text.match(/\d+/g) ?? []).filter((run) => !numbers.has(run) && !numbers.has(String(Number(run))));
  if (stray.length) return `That reply states ${stray.length === 1 ? "a number" : "numbers"} the saved facts and the stay don't: ${[...new Set(stray)].join(", ")}. Use only what's saved, or show the host instead.`;
  const joined = sources.join("\n").toLowerCase();
  const links = text.match(/https?:\/\/\S+|www\.\S+|\b[\w.+-]+@[\w-]+\.[\w.]+\b/gi) ?? [];
  const strayLinks = links.map((link) => link.replace(/[.,!?)]+$/, "")).filter((link) => !joined.includes(link.toLowerCase()));
  if (strayLinks.length) return "That reply has a link or an email address the saved facts don't. Use only what's saved, or show the host instead.";
  return undefined;
}

/** Today at the property, as YYYY-MM-DD. */
export function localDate(now: Date, timeZone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return undefined;
  }
}
