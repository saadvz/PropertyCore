import { joinSplitDigits } from "../hub/digits";
import { cleaningWindow, DOOR_NOT_OPENED, DOOR_WINDOW_OVER, fixedCodePort, type AccessRefusedLines, type DoorAccessPort } from "./doorPort";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPlainLanguageStop, keywordOf } from "../intent";
import { normalize, stripFiller } from "../intent/normalize";
import { spokenTimes } from "../core/spokenTime";
import { parsePhone } from "../core/phone";
import { formatClockTime } from "../core/timezone";
import { smsStopAck } from "../visitor/smsConsent";
import { writeFileAtomic } from "../storage/atomicWrite";
import { addCalendarDays, formatWhen, interpretFeed, zonedInstant, type FeedBlock, type Turnover } from "../hub/calendar";
import { isInjuryReport } from "./injury";
import { isScratchTestNumber } from "./scratch";
import { applyOnboardingAnswer, beginOnboarding, type OnboardingPreview, type OnboardingSession } from "./onboarding";
import {
  BOOKING_SOURCE_KINDS,
  normalizeSnapshots,
  readNotionFixture,
  type BookingSource,
  type BookingSourceKind,
  type JobProvenance,
  type NormalizedSources,
  type SourceConflict,
  type SourceSnapshot,
} from "../hub/sources";
import { fingerprintOf, freshnessOf, GUESTY_POLL_MS, staleAfterMs, type FreshnessStatus, type SourceRecord } from "./freshness";
import { containsCodeToken, redactLine, redactPhone } from "./redact";
import { waitingForYesNote, withoutStopAsk, addressCleaner, asOptedInCleaner, checklistBody, cleanerNextStep, cleanerOptOutHold, CHECKLIST_ASK, CHECKLIST_NOT_DONE, SUPPLY_ARRIVAL_ASK, SUPPLY_DONE_ASK, SUPPLY_NOTED, repairDoneAsk, supplyRepairDoneAsk, doorCodeBody, groupDoorCodeBody, groupIntroBody, groupInviteBody, groupFellBackLine, groupUnconfirmedLine, groupRefusedLine, groupOfferBody, namedAsk, hostDoneLine, hostStartReply, hostStopReply, injuryHoldLine, isPrivateCodeLine, jobHoldLine, offerBody, offerForOthers, optedOutCodeLine, ownerOptOutHoldNote, PHOTO_FIRST, privateCodeLine, reminderBody, movedCleaningBody, movedReminderBody, resumeNote, schedulerOptInBody, usualTimesAsk, arrivalReminderBody, hostNoteOf, withHostNote, type CleanerStep, type OptedInCleaner } from "./cleanerTexts";
import { codeRoute, GroupNotConfirmed, type GroupSeat } from "./groupThread";
import { GROK_HELPER } from "./assistant";
import { codeHandlingText, HEALTH_NOTE, reviewAlert, reviewId, type AuditEvent, type ReviewDetail, type ReviewItem, type ReviewKind } from "./review";
import { mirrorStore, restoreTenantSlice, snapshotStore } from "./sqliteStore";
import { buildVisits } from "../visits/derive";
import { cleaningDue } from "../visits/due";
import { cleaningVisit, type MessageRole, type WindowEvent } from "../visits/events";
import { messageEventId, type VisitLog } from "../visits/store";
import { isOtherScratchTenantPhone, isTenantPhone, SCRATCH_TENANTS } from "./tenants";

export type TextKind =
  | "host-checkout"
  | "host-checkin"
  | "offer"
  /** The first text in the group, once two people have joined. */
  | "intro"
  | "corrected"
  | "cancel-update"
  | "reminder"
  | "confirm"
  | "declined"
  | "stop"
  | "help"
  | "start"
  | "emergency"
  | "opt-in"
  | "pin"
  | "pin-notice"
  | "pin-failed"
  | "pin-held"
  | "started"
  | "done"
  | "next"
  | "held"
  | "review"
  | "resume"
  /** The host's own message, sent only after the host approved its exact text. */
  | "host-message"
  /** The host's saved checklist, to the cleaner after the private code. */
  | "checklist"
  /** Supply Core's "anything running low?", right after the door code, when the host chose to ask on arrival. */
  | "supply-ask"
  /** Visit records (#237): the cleaner hasn't come in by the expected time plus the grace. Once per job, never with the code. */
  | "late-ask"
  /** Visit records (#237): a note for the host, one-to-one: the next check-in at risk, a no-show, readiness, a stray entry. */
  | "visit-note";

export interface CleanerText {
  to: string;
  body: string;
  kind: TextKind;
  /** Set when the text is a group thread or a mirrored copy. A private text omits it. */
  channel?: "group" | "mirror";
  /** Phones in a group thread. Omitted on a private text. */
  audience?: string[];
}

/** Why move_cleaning left a cleaning where it was. */
export type MoveRefusal = "unknown" | "closed" | "not-offered" | "no-cleaner" | "held" | "before-checkout" | "into-check-in" | "too-far" | "past" | "same";

/** A moved cleaning starts at least this long before the next check-in: the time a turnover needs. */
export const MOVE_CHECK_IN_LEAD_MS = 3 * 60 * 60_000;
/** With no next check-in on the calendar, a cleaning moves at most this many days past checkout. */
export const MOVE_MAX_DAYS = 7;

export type JobStatus =
  | "discovered"
  | "awaiting_checkin"
  | "host_confirmed"
  | "offered"
  | "confirmed"
  | "awaiting_departure"
  | "cleared"
  | "in_progress"
  | "done"
  | "declined"
  | "canceled";

export interface JobView {
  id: string;
  departingUid: string;
  arrivingUid: string | null;
  /** Check-in date of the departing stay, when it was read. */
  checkInDate?: string;
  status: JobStatus;
  live: boolean;
  textsBlocked: boolean;
  checkoutDate: string;
  nextCheckInDate: string | null;
  sameDay: boolean;
  checkoutTime: string | null;
  nextCheckInTime: string | null;
  checkoutAt: string | null;
  nextCheckInAt: string | null;
  /** A moved cleaning's start (move_cleaning): its day, its clock time, and the instant. Absent when not moved. */
  movedTo?: { date: string; day: string; time: string; at: string; round: number };
  /** The host moved it after its door code went out (move_cleaning): each update tells the cleaner not to use that code. */
  movedAfterCode?: true;
  /**
   * Its door code went out and the cleaner never texted START or DONE, and a newer cleaning has its
   * times on the same day, or on a later day once this one's day has passed (#323). It stays as it is,
   * but the next "guests have left", START, DONE and photos go to the newer cleaning.
   */
  setAside?: true;
  version: number;
  hostCheckoutVersion: number;
  hostCheckInVersion: number;
  asking: "checkout" | "checkin" | null;
  /** The cleaner's arrival time Grok saved, like 11:30 AM. Absent until one is saved. */
  arrivalTime?: string;
  /** When the cleaning started (START or the cleaner's first message after the code), as an instant. */
  startedAt?: string;
  /** When the cleaner's DONE was taken, as an instant. */
  doneAt?: string;
  /** Photos the cleaner sent during the cleaning, counted when they arrive. */
  photos?: number;
  /** Of those, the photos downloaded and kept, which get_job_photos can link to. */
  photosSaved?: number;
  /** The cleaner's notes during the cleaning, redacted. */
  notes?: string[];
  /** The checklist items the cleaner was sent. */
  checklist?: string[];
  /** When the cleaner answered YES to the checklist question, as an instant. */
  checklistConfirmedAt?: string;
  /** The cleaner's answer to the supplies question after DONE, redacted, or none. */
  supplyReport?: SupplyReport;
  /** The cleaner's answer to the supplies question sent after the door code, redacted, or none. */
  arrivalSupplyReport?: SupplyReport;
}

export interface SupplyReport {
  text?: string;
  none?: true;
  at: string;
}

export interface OutboxView {
  id: string;
  to: string;
  body: string;
  kind: TextKind;
  status: "sent" | "failed" | "canceled" | "uncertain" | "unsent";
  jobId?: string;
  /** Posted to the group, not texted one-to-one. */
  group?: true;
}

export interface Counters {
  sent: number;
  failed: number;
  uncertain: number;
  canceled: number;
  injury: number;
  stop: number;
  help: number;
  polls: number;
  pollFails: number;
  pollDurationMs: number;
}

export interface HealthReport {
  ok: true;
  sends: false;
  note: string;
  openReviews: number;
  staleSources: number;
  counters: Counters;
  codeHandling: string;
}

export class HaltError extends Error {
  constructor(readonly point: "after-accept" | "before-pin") {
    super(`Halted at ${point}`);
    this.name = "HaltError";
  }
}

export interface PollResult {
  polled: boolean;
  reason: "disabled" | "scratch-only" | "not-consented" | "read" | "wrong-tenant" | "permission-denied";
  sent: CleanerText[];
  jobs: JobView[];
  blocks: FeedBlock[];
}

export interface SourceFreshness {
  kind: BookingSourceKind;
  fetchedAt: string | null;
  stale: boolean;
}

/** A saved source: its id and, for a calendar link, a hash of the link it reads. Never the link. */
export interface SourceClaim {
  id: string;
  origin?: string;
}

export interface SyncState {
  reason: PollResult["reason"];
  conversation: "closed" | "open";
  /** Source ids the engine holds a snapshot for, in dedupe order. */
  sources: string[];
  conflicts: SourceConflict[];
  fallback?: string;
  freshness?: SourceFreshness[];
  provenance?: JobProvenance[];
}

export interface MessagingView {
  requested: "cleaner-only" | "group";
  actual: "cleaner-only" | "native" | "mirrored";
  excluded: string[];
  note?: string;
}

export interface SetupView {
  activated: boolean;
  step: string;
  tenantId: string;
  address: string;
  prompt: string;
  prompts: string[];
  sealed: boolean;
}

export interface SetupResult {
  handled: boolean;
  reason: ReceiveReason | "onboarding";
  sent: CleanerText[];
  setup: SetupView;
}

export type ReceiveReason =
  | "disabled"
  | "duplicate"
  | "help"
  | "emergency"
  | "stop"
  | "start"
  | "scheduled"
  | "declined"
  | "ignored"
  | "scratch-only"
  | "host-time"
  | "departure"
  | "opted-in"
  | "done"
  | "wrong-tenant"
  | "review"
  | "held"
  | "stood-down"
  | "retry";

/** What Cleaner Core did with an inbound text, for Grok to read beside the message. */
export type MessageHandled = "opted-in" | "confirmed" | "declined" | "done" | "stop" | "start" | "injury" | "code-held" | "checklist-asked" | "checklist-not-done" | "supply-report" | "repair-report" | "none" | "sent";

export interface ReceiveResult {
  handled: boolean;
  reason: ReceiveReason;
  sent: CleanerText[];
  /** Set only when `grokReadsMessages` is on. */
  outcome?: MessageHandled;
}

export interface ReminderResult {
  sent: CleanerText[];
  failed: string[];
}

export interface CleanerSink {
  send(text: CleanerText): void | Promise<void>;
}

export interface ReminderTrigger {
  id: string;
  kind: "morning-of" | "days-before-checkout";
  localTime: string;
  days?: number;
  /** Trigger ids whose reminder, once sent for the same checkout, counts as this one. */
  replaces?: string[];
}

/**
 * When a job's first offer may go to the cleaner. It only ever holds the offer: the offer still
 * waits for the host's confirmed times, the opt-in, and every other gate.
 */
export type OfferTrigger =
  | { kind: "when-confirmed" }
  | { kind: "days-after-check-in"; days: number; localTime: string }
  | { kind: "days-before-checkout"; days: number; localTime: string };

export interface CleanerCoreOptions {
  enabled: boolean;
  /**
   * With no next check-in, the latest day a cleaning may move to (move_cleaning). Unset: 7 days past checkout. The
   * live desk passes the day after a repair block that starts within them, so the clean can follow the repairs (#243).
   */
  moveUntil?: (checkoutDate: string) => string;
  property: { id: string; address: string; timeZone: string; defaultCheckout?: string; defaultCheckIn?: string };
  /** Host who confirms times and receives the schedule text. */
  ownerPhone: string;
  /** Approved cleaner. The door code is a private text to this number, and only after opt-in and departure. */
  cleaner: { phone: string; approved: boolean };
  /**
   * Where the door code comes from: the property hub's door access request on the live service, or a
   * fixed made-up code (fixedCodePort). The engine asks only after its own checks pass.
   */
  access?: DoorAccessPort;
  /** Host lines for a refused door access request, kept once per job. Unset reasons use DOOR_NOT_OPENED. */
  accessRefused?: AccessRefusedLines;
  /**
   * The checkout-time release on connected locks: "on" sends the cleaner's code at checkout without
   * the host's "guests have left"; "offline" (a lock is offline) and "off" keep today's nudge.
   */
  codeAtCheckout?: () => "on" | "off" | "offline";
  /** How the host's lock notes name the cleaner ("Ana"). Never a phone. */
  cleanerLabel?: string;
  /** Name in the cleaner opt-in text. */
  hostName?: string;
  /** Numbers that share a group thread. They never receive the door code. */
  groupPhones?: string[];
  /** Landlord already approved texting this owner. A phone number alone is not consent. */
  consented?: boolean;
  sink: CleanerSink;
  now?: () => Date;
  triggers?: ReminderTrigger[];
  /**
   * When set, the first offer waits for this trigger and for the end of quiet hours, and
   * runReminders sends it once it is due. Unset keeps the offer right after the times are confirmed.
   */
  offerTrigger?: OfferTrigger;
  /** The reminder names the checkout and asks the cleaner for an arrival time. */
  reminderAsksArrival?: boolean;
  /**
   * The property's name in the new-booking question. When set, the question names the stay and
   * offers the usual checkout and check-in times. Set it only when both usual times are saved.
   */
  usualTimesName?: string;
  /** When set, jobs and the outbox reload after a process restart. */
  dataDir?: string;
  /** Scratch tenant id. Other Scratch tenants' phones are ignored and never texted. */
  tenantId?: string;
  /** Host asked for a group. The engine decides native, mirrored, or cleaner-only. */
  messaging?: {
    requested: "cleaner-only" | "group";
    capable: boolean;
    participants: { phone: string; role: "owner" | "manager" | "observer" | "cleaner"; approved?: boolean }[];
  };
  /**
   * Local quiet window. Overnight windows wrap. Reminders wait. The door code does not.
   * null means none, and a window stored by an earlier run is ignored. Unset keeps a stored window.
   */
  quietHours?: { from: string; until: string } | null;
  /** This tenant was created by onboarding and must not see Lane or Court phones. */
  isolate?: boolean;
  /** Set when publishing an onboarded tenant. */
  origin?: "onboarding";
  /** Milliseconds after the last successful fetch before the turn is STALE_SOURCE. Default is three missed hourly polls. */
  staleAfterMs?: number;
  /** Record a fetch time on Guesty Lite polls that do not carry one. */
  watchFreshness?: boolean;
  /** Mirror the redacted store into SQLite and allow backup. */
  sqlite?: boolean;
  /** Crash point. after-accept leaves an offer uncertain. before-pin saves clearance and does not send the code. */
  halt?: "after-accept" | "before-pin";
  /** When set, a poll older than one Guesty Lite interval writes a scheduled snapshot here. */
  backupDir?: string;
  /** Live texts go only to these numbers, or to the numbers this check passes. Scratch fixtures leave this unset and keep the 555 lock. */
  allowlist?: readonly string[] | ((phone: string) => boolean);
  /** When this returns true, the sink is not called and nothing is recorded as sent. */
  holdSends?: () => boolean;
  /** Hold the cleaner opt-in and the offer until the host has confirmed both times. */
  deferCleanerTexts?: boolean;
  /** Opt-in sentence. Unset keeps the Scratch scheduler sentence. */
  optInBody?: string;
  /** STOP sentence. Unset keeps the shared acknowledgement. */
  stopReply?: string;
  /** A cleaner STOP also texts the host that the job is on hold. */
  noteHostOnStop?: boolean;
  /** Used only when this tenant has no saved consent yet. A stored choice wins. */
  cleanerConsent?: "pending" | "in" | "out";
  /**
   * True when this phone's invite is already out from another property of the account
   * (saadvz/PropertyCore#190): this engine sends none of its own until the person answers there.
   */
  optInElsewhere?: (phone: string) => boolean;
  /**
   * Called after a text from the person moves them (the cleaner or a contact) to "in" by their YES, or
   * to "out" by their STOP. Never called for the account* methods, so an account change can't loop.
   */
  onConsent?: (phone: string, consent: "in" | "out") => void;
  /** Host already texted STOP before this store existed. A saved choice wins. */
  ownerOptedOut?: boolean;
  /** Host sentence after the private text is accepted. Unset keeps the fixture sentence. */
  pinSentBody?: string;
  /** Host sentence when the private text fails. Unset keeps the fixture sentence. */
  pinFailedBody?: string;
  /**
   * Grok reads every inbound text. A cleaner text that is not a keyword (YES, NO, DONE, STOP,
   * START, HELP) gets no generic guide reply, and receive reports what it did as `outcome`.
   * Unset keeps the guide reply for the Scratch CLI and the smoke runs.
   */
  grokReadsMessages?: boolean;
  /**
   * How long a checkout change after the offer waits before the cleaner's "Update" text goes, so
   * a quick second change replaces it, and a change back sends nothing. Unset or 0 sends at once.
   * A held update goes out on sendDueUpdates, runReminders, or the cleaner's next YES.
   */
  updateSettleMs?: number;
  /** Who a host text tells them to talk to. Unset is "your Grok Bot"; a Claude deployment passes "Claude". */
  helperName?: string;
  /** The host's checklist, sent to the cleaner once per job right after the private code. */
  checklist?: { name: string; items: string[] };
  /** DONE waits until the cleaner has sent a photo. */
  photosRequired?: boolean;
  /** The cleaner's other texts during the cleaning are kept as job notes. */
  supplyNotes?: boolean;
  /** Supply Core is on: the done text also asks what's running low, and the next reply is the answer. */
  supplyAsk?: boolean;
  /**
   * With supplyAsk: the question goes on its own right after the door code instead, so what's low can
   * be delivered while the cleaner is there. The done text then leaves supplies out.
   */
  supplyAskOnArrival?: boolean;
  /**
   * Fixer Core is on and the host chose it: the done text also asks "Anything broken?", and the
   * next reply is labeled repair-report (with Supply Core on too, it covers supplies as well).
   */
  repairAsk?: boolean;
  /** The cleaner's saved name. The done text uses its first word. A group text names them itself. */
  cleanerName?: string;
  /**
   * Visit records (#237): the property's visit log, written at each text in or out and each window change. With
   * `notify` (the account's "visits" switch), the clock pass also reads it for the late text and the host's visit notes.
   */
  visits?: { log: VisitLog; cleanerName?: string; notify?: boolean; /** The account has cameras on (#237 camera departures). */ cameras?: boolean };
  /**
   * The host's other instructions, added to the end of the door code text, so the cleaner reads them
   * as the cleaning starts. LiveDesk sets it only when instructions are saved, so the Scratch CLI and
   * smoke engines keep their door code copy.
   */
  cleaningNote?: string;
  /** The host reads the thread with the cleaner, by the name the group calls them. Absent keeps one-to-one texts. */
  groupChat?: {
    hostName: string;
    cleanerName: string;
    extra?: { phone: string; name: string }[];
    /** Where the door code goes when the group holds anyone besides the landlord and the cleaner. */
    doorCodeTo?: "group" | "cleaner";
  };
}

export interface InboundText {
  id: string;
  from: string;
  text: string;
  channel?: "group";
  media?: number;
  photos?: number;
}

export interface CleanerCore {
  pollFeed(ical: string, options?: { conversation?: "closed" | "open" }): Promise<PollResult>;
  readSource(source: BookingSource, options?: { conversation?: "closed" | "open" }): Promise<PollResult & SyncState>;
  /**
   * Several sources as one read. Every snapshot is applied together, so no source looks like it
   * removed another's stays. When any one is refused, none is applied.
   */
  readSources(sources: readonly BookingSource[], options?: { conversation?: "closed" | "open" }): Promise<PollResult & SyncState>;
  /**
   * `media` is how many attachments an MMS carried, and `photos` how many of them were saved for the
   * cleaning in progress. During a cleaning every attachment counts as a photo the cleaner sent, even
   * one that couldn't be downloaded. A text with media never gets the generic guide reply.
   */
  receive(input: InboundText): Promise<ReceiveResult>;
  /** The cleaning in progress an MMS from `from` would add photos to. Undefined when there is none or the text was seen. */
  photoJobFor(input: { id: string; from: string }): string | undefined;
  confirmHostTimes(input: { checkout: string; checkIn: string }): Promise<CleanerText[]>;
  /**
   * The host's checkout and next check-in, in minutes after midnight, on the first open turnover.
   * Grok passes them from chat. The cleaner's next text goes out as it would after a host text.
   */
  setHostTimes(input: { checkout: number; checkIn: number; keepCheckIn?: boolean }): Promise<CleanerText[]>;
  /** The cleaning setHostTimes would time now, or undefined when none is left to time. */
  timesTargetId(): string | undefined;
  /** When the held checkout update goes out, as an ISO time. Undefined when no update is held. */
  updateDueAt(): string | undefined;
  /** Sends a held checkout update whose hold has ended. */
  sendDueUpdates(): Promise<CleanerText[]>;
  /**
   * Times every open turnover the host hasn't timed yet with the same checkout and check-in, in
   * minutes after midnight, in a group setup. Turnovers that already have a host time keep it.
   * Offers still go one at a time.
   */
  setOpenTimes(input: { checkout: number; checkIn: number }): Promise<{ timed: number; sent: CleanerText[] }>;
  /**
   * Times one named cleaning, in minutes after midnight, as an Airbnb email gives them (#244): the
   * same facts confirm_times adds, then whatever the existing rules send for a changed time. A side
   * left out is unchanged. Refused for a cleaning called off, declined, under way or done, and for
   * one whose door code already went out.
   */
  setJobTimes(input: { jobId: string; checkout?: number; checkIn?: number }): Promise<{ applied: boolean; reason?: "unknown" | "closed" | "code-sent"; sent: CleanerText[] }>;
  /** Calls off one cleaning on the host's yes, the way a stay leaving the calendar does. Never one cleared or under way. */
  callOffJob(jobId: string): Promise<{ calledOff: boolean; sent: CleanerText[] }>;
  /**
   * Moves one cleaning to another start between its checkout and the next check-in, on the host's yes
   * (move_cleaning), and puts the cleaner back on it after a decline. The cleaner gets an update text
   * and must reply YES, as for any offer. Refused before checkout, into the next check-in, in the past,
   * for a cleaning called off, under way or done, without an opted-in cleaner, and while the cleaning is
   * paused. A cleaning whose door code already went out can move too: that code's round ends, so on
   * connected locks it comes off the lock, and a new one is made at the cleaner's YES and goes out at the
   * moved start. Never sends a code.
   */
  moveCleaning(input: { jobId: string; date: string; minutes: number }): Promise<{ applied: boolean; reason?: MoveRefusal; sent: CleanerText[] }>;
  /** Why a move of this cleaning to this start would be refused, or undefined when it would be taken. Changes nothing. */
  moveCheck(input: { jobId: string; date: string; minutes: number }): MoveRefusal | undefined;
  /** The host told Grok the guests have left. The door code goes out under the same rules as before. */
  hostDeparture(id: string): Promise<ReceiveResult>;
  /** The host told Grok to send an uncertain offer or reminder once more. */
  hostRetry(id: string): Promise<ReceiveResult>;
  /**
   * The host told Grok to pause the cleaning. No offer, reminder, or door code goes out until the host
   * resumes it. The cleaner gets one short hold line. A second pause sends nothing.
   */
  hostHold(id: string): Promise<ReceiveResult>;
  /** Jobs that keep the number on cleaning: offered, confirmed, waiting on departure, cleared, or under way. */
  liveJobs(): { id: string; checkoutDate: string; status: JobStatus }[];
  /** The texts standing down would send: one canceled update per job someone was already told about. */
  standDownTexts(): { jobId: string; to: "cleaner" | "host"; body: string }[];
  /** Calls off every offered or confirmed job the host's stand-down covers, and sends each canceled update once. */
  hostStandDown(id: string): Promise<ReceiveResult>;
  resumeJob(): Promise<CleanerText | null>;
  groupPinSettled(): boolean;
  jobOnHold(): boolean;
  /**
   * True when this property is waiting on a reply from this phone: the cleaner's invite or a contact's
   * awaits YES, an offer is out, the checklist or supplies question is open, or a cleaning is under way.
   */
  waitingOn(phone: string): boolean;
  /** This phone's consent here: the cleaner's or a contact's. Undefined for the host or a phone not on this property. */
  consentOf(phone: string): "pending" | "in" | "out" | undefined;
  /** The person said YES on another property: pending moves to in, with no text, and the next step runs. Never out to in. */
  accountOptIn(phone: string): Promise<CleanerText[]>;
  /** The person's STOP on the account: out, with today's holds and the host note. No text to the person. */
  accountStop(phone: string): Promise<void>;
  /** The person's START on the account: what START does in this engine, with no text to the person. A contact goes back to pending. */
  accountStart(phone: string): Promise<void>;
  /** The host's STOP or START, heard while no engine was open: what that text does here, with no reply. */
  ownerKeyword(keyword: "stop" | "start"): void;
  runReminders(): Promise<ReminderResult>;
  jobs(): JobView[];
  outbox(): OutboxView[];
  transcript(): string[];
  blocks(): FeedBlock[];
  lastSync(): SyncState;
  beginOnboarding(): SetupView;
  attachPreview(kind: "guesty-lite" | "notion", body: string): void;
  /**
   * The saved sources, in dedupe order. Each one keeps the held snapshot read from the same link
   * (by origin), even when its name or place changed. A held snapshot no saved source claims is
   * forgotten, so its stays leave the next read. Returns the ids it holds a snapshot for. Sends nothing.
   */
  keepSources(saved: readonly SourceClaim[]): string[];
  /** Upcoming open jobs the next read would call off if only these sources were saved. Changes nothing. */
  wouldCancel(saved: readonly SourceClaim[]): { checkoutDate: string }[];
  answerOnboarding(input: { id: string; from: string; text: string }): Promise<SetupResult>;
  setupView(): SetupView | undefined;
  messagingView(): MessagingView | undefined;
  markReady(): void;
  /** Sends the cleaner opt-in, then any text that was waiting on the host's times. */
  releaseCleanerTexts(): Promise<CleanerText[]>;
  /**
   * One Scratch turnover from a checkout clock and the next check-in clock.
   * Does not read a calendar. A second call does not add a job or send an offer.
   * A past checkout does not release the door code.
   */
  addTestTurn(input: { checkout: string; checkIn: string }): Promise<{ created: boolean; reason?: "exists" | "times" | "refused" }>;
  cleanerHasOptedOut(): boolean;
  fileReview(kind: ReviewKind): Promise<ReceiveResult>;
  replay(): Promise<{ sent: CleanerText[] }>;
  backup(dest: string): void;
  restore(backupPath: string): void;
  health(): HealthReport;
  reviews(): ReviewItem[];
  auditTrail(): AuditEvent[];
  sourceHealth(): SourceRecord[];
  revealPin(role: "cleaner" | "observer" | "owner" | "manager"): string | undefined;
  stampFetchedAt(iso: string): void;
  /** One record of whether this door-code text was accepted, delivered, or failed. */
  reportPin(id: string, status: string): Promise<void>;
  /** True when the current door-code text was accepted and has not failed. */
  pinAccepted(): boolean;
  /** The word read_outbox should show for this door-code text. */
  pinShownStatus(id: string): "sent" | "delivered" | "failed" | "undelivered" | undefined;
  /** True once after a failure, then clear. */
  pullPinFailure(): boolean;
  hostNotes(): string[];
  /** The same notes with the id each one is kept under, so a caller can tell which it has already shown. */
  hostNoteEntries(): { id: string; body: string }[];
  keepHostNote(id: string, body: string): void;
  /** The cleaner's codes a connected lock should hold now. Never a code. */
  wantedCodes(): { jobId: string; person: string; window: { from: string; until: string } }[];
  /** On connected locks, marks a new hold: nothing goes again until the host's "guests have left". */
  lockHeld(): void;
  /** The checkout-time release, when codeAtCheckout says "on". */
  checkoutRelease(): Promise<CleanerText[]>;
  /**
   * A moved cleaning whose guests were already cleared: its code goes once its moved start arrives,
   * through the same release and checks as "guests have left". Sends nothing else.
   */
  movedRelease(): Promise<CleanerText[]>;
  /** Host notes every 30 minutes while a turnover on connected locks is paused. */
  pausedReminders(): void;
  /** The new-booking question that offers the usual times, when usualTimesName is set and the stay's check-in is known. */
  newBookingAsk(jobId: string): string | undefined;
  /**
   * True once a job's first-text day has come: the schedule's day and time, or 9:00 AM the day before
   * checkout when the offer goes as soon as the times are confirmed. Never later than the day before
   * checkout. Quiet hours don't count here; they still hold the text itself.
   */
  offerDayReached(jobId: string): boolean;
  /** Marks a job that took the usual times without the host: its code waits for "guests have left". */
  markUsualTimes(jobId: string): void;
  holdNotice(): string | undefined;
  notePrivateCodeDelivered(): void;
  /** Keeps a door code in memory after a later tool call opens the seal. Does not write it. */
  rememberPin(pin: string): void;
  /** Saves the cleaner's arrival time on the open job's checkout day. False when no job is open. Sends nothing. */
  saveArrival(minutes: number): boolean;
  /**
   * True when the host's own message can go now to `to`: "group" for the group thread, or the phone
   * of the cleaner or a saved group contact. The person must have opted in, and the number must pass the allowlist option.
   */
  canSendHostMessage(to: string): boolean;
  /**
   * Sends the host's own approved message through the one send point, as kind host-message. Quiet
   * hours don't hold it, because the host chose to send it now. Null when a rule held it or it failed.
   */
  sendHostMessage(input: { to: string; body: string }): Promise<CleanerText | null>;
  /** How many host messages went out after `since`. */
  hostMessagesSince(since: Date): number;
  /** The phones in the group thread now, sorted. Empty without group chat. */
  groupMembers(): string[];
}

const START_ACK = "You're opted back in. Reply YES if you still want this turnover. Reply STOP to opt out.";
/** A contact's START after their STOP: they're asked again, and their YES puts them back in. */
const contactStartAck = (address: string) => `You're opted back in to cleaning texts for ${address}. Reply YES to join, or STOP to opt out.`;
const DECLINED = "Okay, that turnover is not scheduled.";
const HOST_INJURY = "If someone is hurt, call 911 now.";
const CLEANER_HURT = "If someone is hurt, call 911 now. I've let the host know.";
const CLEANER_HURT_MISSED = "If someone is hurt, call 911 now. I couldn't reach the host, so please call them too.";
/** The host's line when the door code text failed, unless the options give their own. */
const PIN_FAILED_BODY = "The door code didn't reach the cleaner. We'll try again in a few minutes.";
export const SAFETY = new Set<TextKind>(["stop", "start", "emergency"]);

/** Every run of 4 or more digits, even split by spaces, dots, dashes, underscores, or slashes, as [redacted]. */
export function redactDigitRuns(text: string): string {
  return text.replace(/\d(?:[\s.\-_/\u2010-\u2015]*\d){3,}/g, "[redacted]");
}

/** Texts that ask the cleaner their own YES or NO. */
const CLEANER_QUESTIONS = new Set<TextKind>(["offer", "corrected", "opt-in"]);
const JOB_TEXTS = new Set<TextKind>(["offer", "corrected", "confirm", "reminder", "cancel-update", "declined", "started", "done", "checklist", "supply-ask"]);
/**
 * Engine job texts that carry a due group intro in the same post, the intro first. Two texts sent
 * back to back into a group can reach each phone in a different order. The door code, the injury
 * alert, and the landlord's own messages always go on their own.
 */
const INTRO_RIDES = new Set<TextKind>(["offer", "corrected", "confirm", "reminder", "cancel-update", "declined", "started", "done", "next", "checklist", "supply-ask"]);
/** Job notes kept during a cleaning, newest last, and the length of each. */
const MAX_NOTES = 5;
const MAX_NOTE = 200;
/** Job texts that go into the group while it has two or more people in it. */
export const GROUP_ROUTED: ReadonlySet<TextKind> = new Set<TextKind>([
  "offer",
  "corrected",
  "cancel-update",
  "reminder",
  "confirm",
  "declined",
  "started",
  "done",
  "next",
  "checklist",
  "supply-ask",
  "held",
  "emergency",
  "host-message",
]);

const HOST_DIRECT = new Set<TextKind>(["host-checkout", "host-checkin", "pin-failed", "pin-held", "resume", "visit-note"]);
const GROUP_PREFIX = "Group text: ";
const MIRROR_PREFIX = "Copy of the group text: ";
const DEFAULT_TRIGGERS: ReminderTrigger[] = [{ id: "morning-of", kind: "morning-of", localTime: "08:00" }];
const TEST_TURN_ID = "scratch-test-turn";
const TEST_TURN_NEXT = "scratch-test-next";

/**
 * Usage:
 *   const core = openCleanerCore({ enabled: cleanerCoreEnabled(env), property, ownerPhone, cleaner, consented: true, sink, now, dataDir });
 *   await core.pollFeed(icalText);
 *   await core.receive({ id, from: ownerPhone, text: "YES" });
 * With door access (`access`), the opted-in cleaner receives the offer, the scheduled confirmation, and the reminder.
 * That cleaner's YES confirms the job. The host's YES confirms times, not the offer.
 *   await core.runReminders();
 * Flag off returns reason "disabled" and sends nothing. With no door access, no door code is sent.
 * With door access, the approved cleaner must opt in and the host must confirm departure first.
 */
export function openCleanerCore(options: CleanerCoreOptions): CleanerCore {
  return new Engine(options);
}

interface Announced {
  checkoutDate: string;
  checkoutMinutes: number;
  nextCheckInDate: string | null;
  checkInMinutes: number | null;
  /** The move round the cleaner was last told about. Absent before any move. */
  move?: number;
}

/** A job in one of these keeps the number on cleaning. */
const LIVE_STATUSES = new Set<JobStatus>(["offered", "confirmed", "awaiting_departure", "cleared", "in_progress"]);
/** The cleanings whose cleaner holds a code on a connected lock: from their YES until DONE. */
const CODE_STATUSES = new Set<JobStatus>(["confirmed", "awaiting_departure", "cleared", "in_progress"]);
/** What a stand-down calls off. A cleared or started cleaning is never called off: the stand-down waits for it. */
const STAND_DOWN_STATUSES = new Set<JobStatus>(["offered", "confirmed", "awaiting_departure"]);

interface Job {
  id: string;
  departingUid: string;
  arrivingUid: string | null;
  /** Check-in date of the departing stay. Absent on a job saved before it was kept. */
  checkInDate?: string;
  checkoutDate: string;
  nextCheckInDate: string | null;
  sameDay: boolean;
  version: number;
  sourceSequence: number;
  contentHash: string;
  canceled: boolean;
  /** Called off on the host's yes while the calendar still showed the stay. Only a new checkout date brings it back. */
  calledOff?: boolean;
  declined: boolean;
  announced: Announced | null;
  started: boolean;
  done: boolean;
  /** Every source UID this booking was read under while the job was live. Absent means only its id. */
  aliases?: string[];
  /** The cleaner's arrival instant on the checkout day, saved by Grok. */
  arrivalAt?: string;
  /** When the cleaning started: START, or the cleaner's first other message after the code. */
  startedAt?: string;
  /** When DONE was taken. */
  doneAt?: string;
  /** A hold on connected locks: this cleaning's code goes out again only on the host's "guests have left". */
  autoReleaseOff?: boolean;
  /** When the code went out at checkout time without the host's "guests have left". */
  autoReleasedAt?: string;
  /**
   * The job took the property's usual times because the host never gave any. Its code then waits for
   * the host's "guests have left" even with codeAtCheckout on, until the host sets the times.
   */
  usualTimes?: boolean;
  /** Bumped when a hold revoked a code already sent, so the release makes and sends a new one. */
  releaseRound?: number;
  /**
   * The host-approved start of a moved cleaning: a day and time after checkout and before the next
   * check-in (move_cleaning). The reminder, the code release, the lock window and the visit window
   * read it. Absent means the cleaning starts at checkout, as before.
   */
  cleanOn?: { date: string; minutes: number };
  /** Bumped by each move, and when a move stops fitting, so the cleaner is asked again and must say YES again. */
  moveRound?: number;
  /**
   * Bumped each time a called-off cleaning comes back with its stay (#324). The cleaner may have been
   * told it was canceled, so they get a new offer and must say YES again.
   */
  returnRound?: number;
  /** The host moved this cleaning after its door code went out: the update tells the cleaner not to use that code. */
  movedAfterCode?: boolean;
  /**
   * Photos the cleaner sent during the cleaning, counted when they arrive, so a failed download
   * never keeps DONE waiting.
   */
  photos?: number;
  /** Of those, the photos downloaded and kept. */
  photosSaved?: number;
  /** The cleaner's notes during the cleaning, redacted, at most 5. */
  notes?: string[];
  /** The checklist items sent to the cleaner. */
  checklist?: string[];
  /** Set while DONE's checklist question waits for the cleaner's YES or NO. */
  checklistAskedAt?: string;
  /** The outbox id of that question, so a later question to the cleaner can take over their reply. */
  checklistAskId?: string;
  /** When the cleaner answered YES to the checklist question. */
  checklistConfirmedAt?: string;
  /** When the done text asked what's running low. */
  supplyAskedAt?: string;
  /** The cleaner's supplies answer. */
  supplyReport?: SupplyReport;
  /** When the supplies question went right after the door code. */
  arrivalSupplyAskedAt?: string;
  /** The cleaner's answer to that question. */
  arrivalSupplyReport?: SupplyReport;
}

interface Clearance {
  jobId: string;
  checkoutDate: string;
  minutes: number;
  hostVersion: number;
  /** When the host cleared the guests. A connected lock's code starts then when that's before checkout. */
  at?: string;
}

interface HostFact {
  jobId: string;
  field: "checkout" | "checkin";
  version: number;
  minutes: number;
  /** When the time was saved. Older stores have none, and their updates are never held. */
  at?: string;
}

/** A host time cleared when its stay's dates moved, kept with the checkout it was for, for the hours log (#238). */
interface ClearedHostFact extends HostFact {
  checkoutDate: string;
}

/** The most cleared host times the store keeps; the oldest go first. */
const MAX_CLEARED_HOST_FACTS = 200;

interface Tombstone {
  uid: string;
  version: number;
  contentHash: string;
  /** The host called it off (callOffJob). Only a new checkout date brings it back. */
  calledOff?: true;
}

interface ActionLease {
  version: number;
  actor: string;
  source: string;
  reason: string;
  at: string;
  state: "open" | "committed" | "uncertain" | "expired" | "revoked";
}

interface OutboxItem extends OutboxView {
  lease?: ActionLease;
}

interface Stored {
  schemaVersion: 1;
  tenantId?: string;
  jobs: Job[];
  hostFacts: HostFact[];
  /** Host times a moved date cleared. Never read back by the engine: only the hours log reads them. */
  clearedHostFacts?: ClearedHostFact[];
  tombstones: Tombstone[];
  outbox: OutboxItem[];
  inboundIds: string[];
  transcript: string[];
  optedOut: boolean;
  injurySent: string[];
  blocks: FeedBlock[];
  cleanerConsent?: "pending" | "in" | "out";
  clearances?: Clearance[];
  onboarding?: OnboardingSession;
  origin?: "onboarding";
  activated?: boolean;
  quietFrom?: string;
  quietUntil?: string;
  isolate?: boolean;
  participantConsent?: { phone: string; consent: "pending" | "in" | "out" }[];
  sourceRecords?: SourceRecord[];
  /** The last snapshot of each source, by source id. Booking dates and UIDs only. */
  snapshots?: Record<string, SourceSnapshot>;
  reviews?: ReviewItem[];
  audit?: AuditEvent[];
  counters?: Counters;
  hostGroup?: "pending" | "in" | "out";
  problemHold?: boolean;
  ownerOptedOut?: boolean;
  holdCause?: "cleaner" | "owner" | "injury";
  /** When the current hold began on connected locks, for the paused reminders. */
  heldAt?: string;
  pinFailurePending?: boolean;
  pinPhase?: { id: string; phase: "accepted" | "delivered" | "failed" | "undelivered" }[];
  groupPinTerminal?: boolean;
  lastIntro?: string;
  hostNotes?: { id: string; body: string }[];
}

/** One file can hold several tenants. A single-tenant file stays the flat step D shape. */
type StoreFile = Partial<Stored> & { schemaVersion: 1; tenants?: Record<string, Stored>; pin?: unknown };

interface Draft {
  id: string;
  jobId?: string;
  to: string;
  body: string;
  kind: TextKind;
  channel?: "group" | "mirror";
  audience?: string[];
  afterSend?: () => void;
}

class Engine implements CleanerCore {
  private readonly enabled: boolean;
  private readonly owner: string | undefined;
  private readonly cleanerPhone: string | undefined;
  /** The code, for leak checks and "is a code saved". The text's code comes from access, at release. */
  private pin: string | undefined;
  private readonly access: DoorAccessPort | undefined;
  private readonly hostName: string;
  private readonly groupPhones: string[];
  private cleanerConsent: "pending" | "in" | "out" = "pending";
  private clearances: Clearance[] = [];
  private readonly triggers: ReminderTrigger[];
  private readonly defaultCheckout: number;
  private readonly defaultCheckIn: number;
  private jobsState: Job[] = [];
  private hostFacts: HostFact[] = [];
  private clearedHostFacts: ClearedHostFact[] = [];
  /** Set while the cleaner's YES sends a held update early. */
  private sendHeldUpdate = false;
  private tombstones: Tombstone[] = [];
  private outboxState: OutboxItem[] = [];
  private inboundIds: string[] = [];
  private transcriptState: string[] = [];
  private optedOut = false;
  private everConsented: boolean;
  private injurySent: string[] = [];
  private blockState: FeedBlock[] = [];
  private readonly now: () => Date;
  private readonly file: string | undefined;
  private readonly tenantId: string;
  /** The last snapshot of each source, by source id. Saved, so a restart keeps every source. */
  private readonly latest = new Map<string, SourceSnapshot>();
  private sourceOrder: string[] = [];
  private conflictState: SourceConflict[] = [];
  private provenanceState: JobProvenance[] = [];
  private fallbackText: string | undefined;
  private readonly messaging: CleanerCoreOptions["messaging"];
  private quiet: { from: string; until: string } | undefined;
  private isolate: boolean;
  private origin: "onboarding" | undefined;
  private activated = false;
  private participantConsent = new Map<string, "pending" | "in" | "out">();
  private readonly groupChat: CleanerCoreOptions["groupChat"];
  private hostGroup: "pending" | "in" | "out" = "pending";
  private hostGroupSaved = false;
  private problemHold = false;
  /** When the current hold began on connected locks. */
  private heldAt: string | undefined;
  private ownerOptedOut = false;
  private holdCause: "cleaner" | "owner" | "injury" | undefined;
  private pinFailurePending = false;
  private pinPhase = new Map<string, "accepted" | "delivered" | "failed" | "undelivered">();
  private groupPinTerminal = false;
  /** The members (sorted, comma-joined) of the last group that was introduced. A different membership gets a fresh intro. */
  private lastIntro: string | undefined;
  private hostNoteState: { id: string; body: string }[] = [];
  private session: OnboardingSession | undefined;
  private previewFeeds: { kind: "guesty-lite" | "notion"; body: string }[] = [];
  private syncState: SyncState = { reason: "read", conversation: "open", sources: [], conflicts: [] };
  private readonly thresholdMs: number;
  private readonly watchFreshness: boolean;
  private readonly sqlite: boolean;
  private readonly halt: CleanerCoreOptions["halt"];
  private readonly backupDir: string | undefined;
  private deferCleaner: boolean;
  private hadStoredConsent = false;
  private storeLoaded = false;
  private readonly inflight = new Set<string>();
  private pendingIntros: CleanerText[] = [];
  /** Inbound ids being handled that carried media. They never get the generic guide reply. */
  private readonly withMedia = new Set<string>();
  private sourceRecords: SourceRecord[] = [];
  private reviewItems: ReviewItem[] = [];
  private auditLog: AuditEvent[] = [];
  private counters: Counters = emptyCounters();
  private nextFetchedAt: string | undefined;
  private lastBackupAt = 0;

  constructor(private readonly options: CleanerCoreOptions) {
    this.enabled = options.enabled;
    this.owner = parsePhone(options.ownerPhone);
    this.cleanerPhone = parsePhone(options.cleaner.phone);
    // The port is the one way a code reaches a text. The engine never stores the code.
    this.access = options.access;
    const pin = options.access?.codeForChecks()?.trim();
    this.pin = pin && /^\d{4,8}$/.test(pin) ? pin : undefined;
    this.hostName = options.hostName?.trim() || "Scratch";
    this.groupPhones = (options.groupPhones ?? []).flatMap((phone) => {
      const parsed = parsePhone(phone);
      return parsed ? [parsed] : [];
    });
    this.triggers = options.triggers ?? DEFAULT_TRIGGERS;
    this.defaultCheckout = minutesOf(options.property.defaultCheckout ?? "11:00");
    this.defaultCheckIn = minutesOf(options.property.defaultCheckIn ?? "16:00");
    this.everConsented = options.consented === true;
    this.now = options.now ?? (() => new Date());
    this.file = options.dataDir ? join(options.dataDir, "cleaner-core.json") : undefined;
    this.tenantId = options.tenantId?.trim() || options.property.id;
    this.messaging = options.messaging;
    this.quiet = options.quietHours ?? undefined;
    this.isolate = options.isolate === true;
    this.origin = options.origin;
    this.thresholdMs = staleAfterMs(process.env, options.staleAfterMs);
    this.watchFreshness = options.watchFreshness === true;
    this.sqlite = options.sqlite === true;
    this.halt = options.halt;
    this.backupDir = options.backupDir;
    this.deferCleaner = options.deferCleanerTexts === true;
    this.groupChat = options.groupChat;
    for (const person of options.messaging?.participants ?? []) this.participantConsent.set(parsePhone(person.phone) ?? person.phone, "pending");
    for (const extra of options.groupChat?.extra ?? []) {
      const phone = parsePhone(extra.phone);
      if (phone) this.participantConsent.set(phone, "pending");
    }
    this.load();
    if (!this.hadStoredConsent && options.cleanerConsent) this.cleanerConsent = options.cleanerConsent;
    if (!this.storeLoaded && options.ownerOptedOut) this.ownerOptedOut = true;
    this.seatHost();
  }

  async pollFeed(ical: string, options?: { conversation?: "closed" | "open" }): Promise<PollResult> {
    const conversation = options?.conversation ?? "open";
    const blocked = this.syncBlocked(conversation);
    if (blocked) return blocked;
    const feed = interpretFeed(ical);
    return this.applySnapshots(
      [this.stamp({ kind: "guesty-lite", sourceId: "guesty-lite", tenantId: this.tenantId, turnovers: feed.turnovers, blocks: feed.blocks })],
      conversation,
    );
  }

  readSource(source: BookingSource, options?: { conversation?: "closed" | "open" }): Promise<PollResult & SyncState> {
    return this.readSources([source], options);
  }

  async readSources(sources: readonly BookingSource[], options?: { conversation?: "closed" | "open" }): Promise<PollResult & SyncState> {
    const conversation = options?.conversation ?? "open";
    const blocked = this.syncBlocked(conversation);
    if (blocked) return this.withSync(blocked);
    const snapshots: SourceSnapshot[] = [];
    for (const source of sources) {
      const snapshot = await source.read();
      if (snapshot.kind !== source.kind) throw new Error("Booking source kind does not match the read.");
      const refused = this.refuseSnapshot(snapshot, conversation);
      if (refused) return refused;
      snapshots.push(this.stamp(snapshot));
    }
    return this.withSync(await this.applySnapshots(snapshots, conversation));
  }

  private refuseSnapshot(snapshot: SourceSnapshot, conversation: "closed" | "open"): (PollResult & SyncState) | undefined {
    const refuse = (reason: "wrong-tenant" | "permission-denied") => this.withSync(this.noteSync({ polled: false, reason, sent: [], jobs: this.jobs(), blocks: this.blocks() }, conversation));
    const permission = snapshot.permission ?? "granted";
    if (permission !== "granted") {
      if (snapshot.tenantId !== "" && snapshot.tenantId !== this.tenantId) return refuse("wrong-tenant");
      this.fallbackText = snapshot.fallback;
      this.counters.pollFails += 1;
      return refuse("permission-denied");
    }
    if (snapshot.tenantId !== this.tenantId) return refuse("wrong-tenant");
    return undefined;
  }

  async receive(input: InboundText): Promise<ReceiveResult> {
    if (!this.enabled) return { handled: false, reason: "disabled", sent: [] };
    const from = parsePhone(input.from);
    if (!from || !this.numberAllowed(from)) return { handled: true, reason: "scratch-only", sent: [] };
    if (this.inboundIds.includes(input.id) || this.inflight.has(input.id)) return { handled: true, reason: "duplicate", sent: [] };
    this.inflight.add(input.id);
    if ((input.media ?? 0) > 0) this.withMedia.add(input.id);
    this.pendingIntros = [];
    const before = this.options.visits ? new Map(this.jobsState.map((job) => [job.id, { startedAt: job.startedAt, doneAt: job.doneAt }])) : undefined;
    try {
      const { label, ...claimed } = await this.receiveClaimed(input, from);
      if (before) this.logInbound(input, from, before);
      const intros = this.takeIntros().filter((intro) => !claimed.sent.includes(intro));
      const result = intros.length > 0 ? { ...claimed, sent: [...intros, ...claimed.sent] } : claimed;
      return this.options.grokReadsMessages ? { ...result, outcome: label ?? outcomeOf(result) } : result;
    } finally {
      this.inflight.delete(input.id);
      this.withMedia.delete(input.id);
    }
  }

  async hostDeparture(id: string): Promise<ReceiveResult> {
    return this.hostAction(id, "guests have left", () => (this.pin ? this.clearDeparture(id) : Promise.resolve(this.markIgnored(id))));
  }

  async hostHold(id: string): Promise<ReceiveResult> {
    return this.hostAction(id, "pause the cleaning", async () => {
      this.inboundIds.push(id);
      if (this.problemHold) {
        this.save();
        return { handled: true, reason: "duplicate", sent: [] };
      }
      this.problemHold = true;
      const to = this.cleanerRecord()?.phone;
      const note = to ? await this.emit({ id: `host-hold:${id}`, to, kind: "held", body: jobHoldLine(this.options.property.address) }) : null;
      this.save();
      return { handled: true, reason: "held", sent: note ? [note] : [] };
    });
  }

  liveJobs(): { id: string; checkoutDate: string; status: JobStatus }[] {
    return this.ordered()
      .map((job) => ({ id: job.id, checkoutDate: job.checkoutDate, status: this.derive(job) }))
      .filter((job) => LIVE_STATUSES.has(job.status));
  }

  standDownTexts(): { jobId: string; to: "cleaner" | "host"; body: string }[] {
    if (!this.owner) return [];
    const to = this.cleanerRecord() ? "cleaner" : "host";
    return this.ordered()
      .filter((job) => STAND_DOWN_STATUSES.has(this.derive(job)) && this.toldOwner(job.id))
      .map((job) => ({ jobId: job.id, to, body: this.canceledBody(job) }));
  }

  async hostStandDown(id: string): Promise<ReceiveResult> {
    return this.hostAction(id, "stand down the cleaning service", async () => {
      this.inboundIds.push(id);
      const called: Job[] = [];
      // The same call-off as a stay leaving the calendar: no reminder, door code, or offer follows.
      for (const job of this.jobsState) {
        if (!STAND_DOWN_STATUSES.has(this.derive(job))) continue;
        job.canceled = true;
        job.version += 1;
        this.counters.canceled += 1;
        this.tombstones.push({ uid: job.id, version: job.version, contentHash: job.contentHash });
        this.dropClearance(job.id);
        this.cancelUnsentPin(job.id);
        this.cancelPendingReminders(job.id);
        called.push(job);
      }
      const sent: CleanerText[] = [];
      for (const job of called) {
        const draft = this.noticeFor(job);
        const text = draft ? await this.emit(draft) : null;
        if (text) sent.push(text);
      }
      this.save();
      return { handled: true, reason: "stood-down", sent };
    });
  }

  private canceledBody(job: Job): string {
    const when = formatWhen(zonedInstant(job.checkoutDate, "12:00", this.options.property.timeZone), this.options.property.timeZone);
    return `Update: the cleaning at ${this.options.property.address} on ${when.day} is canceled, so no need to come. Reply STOP to opt out.`;
  }

  async hostRetry(id: string): Promise<ReceiveResult> {
    return this.hostAction(id, "retry", () => this.retryUncertain(id));
  }

  /** A host decision Grok passes on from chat. It is recorded in the transcript but never read as a text. */
  private async hostAction(id: string, what: string, act: () => Promise<ReceiveResult>): Promise<ReceiveResult> {
    if (!this.enabled) return { handled: false, reason: "disabled", sent: [] };
    if (!this.owner) return { handled: true, reason: "ignored", sent: [] };
    if (this.inboundIds.includes(id) || this.inflight.has(id)) return { handled: true, reason: "duplicate", sent: [] };
    this.inflight.add(id);
    try {
      this.transcriptState.push(`${this.owner} (via Grok): ${what}`);
      return await act();
    } finally {
      this.inflight.delete(id);
    }
  }

  photoJobFor(input: { id: string; from: string }): string | undefined {
    const from = parsePhone(input.from);
    if (!this.enabled || !from || from !== this.cleanerPhone || this.cleanerConsent !== "in") return undefined;
    if (this.inboundIds.includes(input.id) || this.inflight.has(input.id)) return undefined;
    return this.progressJob()?.id;
  }

  /** `label`, when set, is what Grok reads beside the message instead of the label from the reason. */
  private async receiveClaimed(input: InboundText, from: string): Promise<ReceiveResult & { label?: MessageHandled }> {
    this.transcriptState.push(`${from}: ${this.redactInbound(input.text.trim())}`);
    if (this.foreignPhone(from)) {
      this.inboundIds.push(input.id);
      this.save();
      return { handled: true, reason: "wrong-tenant", sent: [] };
    }
    const progress = from === this.cleanerPhone && this.cleanerConsent === "in" ? this.progressJob() : undefined;
    if (progress) this.noteProgress(progress, input);

    const keyword = keywordOf(input.text);
    // Each HELP that comes in counts once: a duplicate never reaches here.
    if (keyword === "help") this.counters.help += 1;
    const grouped = Boolean(this.groupChat && input.channel === "group");
    if (isInjuryReport(input.text)) return this.safety(input.id, () => this.emergency(from, input.id));
    if (keyword === "stop" || isPlainLanguageStop(input.text)) return this.safety(input.id, () => this.stop(from, input.id));
    if (keyword === "start") return this.safety(input.id, () => this.start(from, input.id));
    // Grok reads every other group message and tells the host. Only the host decides to pause a cleaning.
    if (grouped && from === this.owner) {
      const ignored = this.markIgnored(input.id);
      this.save();
      return ignored;
    }
    if (from === this.owner && stripFiller(normalize(input.text)) === "booked on airbnb") {
      const alert = await this.openReview("airbnb-exception", input.id, true);
      this.inboundIds.push(input.id);
      this.save();
      return { handled: true, reason: "review", sent: alert ? [alert] : [] };
    }
    if (this.looksLikeCode(input.text)) {
      const alert = await this.openReview("possible-code-exposure", input.id, true);
      if (this.codeOnly(input.text)) {
        this.inboundIds.push(input.id);
        this.save();
        return { handled: true, reason: "review", sent: alert ? [alert] : [], label: "code-held" };
      }
    }
    if (from === this.owner && stripFiller(normalize(input.text)) === "retry") return this.retryUncertain(input.id);
    const supplyJob = this.supplyWaiting(from, input.text);
    if (supplyJob) return this.answerSupplies(supplyJob, from, input.id, input.text);
    const arrivalJob = this.arrivalSupplyWaiting(from, input.text);
    if (arrivalJob) return this.answerArrivalSupplies(arrivalJob, from, input.id, input.text);
    const asked = this.pin && from === this.cleanerPhone && this.cleanerConsent === "in" ? this.progressJob() : undefined;
    if (asked && this.checklistWaiting(asked) && (isYes(input.text) || isNo(input.text))) return this.answerChecklist(asked, from, input.id, isYes(input.text));
    if (this.pin && from === this.cleanerPhone && isYes(input.text) && this.awaitingOptIn()) return this.optInCleaner(input.id);
    if (from && isYes(input.text) && this.participantConsent.get(from) === "pending" && (this.delivery(`opt-in:${from}`) === "sent" || this.askedToRejoin(from))) {
      return this.optInParticipant(from, input.id);
    }
    if (this.owner && from === this.owner && isYes(input.text) && this.hostInviteOpen()) return this.optInHost(input.id);
    if (this.pin && from === this.cleanerPhone && isDone(input.text)) return this.finish(from, input.id);
    if (this.pin && from === this.owner && isDeparture(input.text) && !grouped) return this.clearDeparture(input.id);
    const moved = await this.moveCheckout(input.id, from, input.text);
    if (moved) return moved;
    if (this.optedOut || !this.everConsented) return this.markIgnored(input.id);

    const result = await this.answer(input.id, from, input.text);
    this.save();
    return result;
  }

  async runReminders(): Promise<ReminderResult> {
    if (!this.enabled || this.optedOut || this.problemHold || !this.scratchReady()) return { sent: [], failed: [] };
    this.pendingIntros = [];
    const sent: CleanerText[] = await this.settleUncertain();
    const failed: string[] = [];
    // An offer held by the offer trigger or quiet hours goes out on the first check after it is due.
    if (this.options.offerTrigger) sent.push(...(await this.drainOne()));
    // A held checkout update whose hold ended goes out on this check, if nothing sent it sooner.
    else if (this.heldJobs().length > 0) sent.push(...(await this.drainOne()));
    if (!this.inQuietHours()) for (const job of this.ordered()) {
      if (!this.canRemind(job)) continue;
      const fact = this.latestFact(job.id, "checkout");
      if (!fact) continue;
      // A moved cleaning is reminded on its own day, at its own time.
      const start = this.cleaningStart(job, fact);
      // With a door code, a reminder still unsent once the cleaning's start (checkout, or the moved start) has passed
      // would land right beside the code text (#180 live run, Nov 23): the code text already tells the cleaner to
      // come, so the late reminder and its arrival question are skipped.
      if (this.pin && this.now().getTime() >= Date.parse(zonedInstant(start.date, hm(start.minutes), this.options.property.timeZone))) continue;
      for (const trigger of this.triggers) {
        if (!this.triggerDue(trigger, start.date)) continue;
        const id = `reminder:${job.id}:${trigger.id}:${start.date}:${fact.version}:${start.minutes}`;
        this.cancelOtherReminders(job.id, trigger.id, id);
        const existing = this.delivery(id);
        if (existing === "sent" || existing === "canceled") continue;
        const replaced = (trigger.replaces ?? []).some((other) => this.delivery(`reminder:${job.id}:${other}:${start.date}:${fact.version}:${start.minutes}`) === "sent");
        if (replaced) continue;
        const when = this.clock(start.date, start.minutes);
        const addressed = addressCleaner(this.cleanerRecord(), {
          kind: "reminder",
          body: job.cleanOn
            ? movedReminderBody(this.options.property.address, when, Boolean(this.options.reminderAsksArrival))
            : this.options.reminderAsksArrival
              ? arrivalReminderBody(this.options.property.address, when)
              : reminderBody(this.options.property.address, when, Boolean(this.pin)),
        });
        if (!addressed) continue;
        const text = await this.emit({
          id,
          jobId: job.id,
          to: addressed.to,
          kind: "reminder",
          body: addressed.body,
        });
        if (text) sent.push(text);
        else if (this.delivery(id) === "failed") failed.push(id);
      }
    }
    if (this.pin) {
      for (const job of this.ordered()) {
        const key = this.pinKey(job);
        if (!key || this.delivery(key) === "sent" || this.delivery(key) === "canceled" || this.groupPinTerminal) continue;
        for (const text of await this.deliverPin(job)) sent.push(text);
      }
    }
    sent.push(...(await this.visitPass()));
    this.save();
    return { sent: [...this.takeIntros(), ...sent], failed };
  }

  jobs(): JobView[] {
    return this.ordered().map((job) => this.view(job));
  }

  outbox(): OutboxView[] {
    return this.outboxState.map((item) => ({
      id: item.id,
      to: item.to,
      body: item.body,
      kind: item.kind,
      status: item.status,
      ...(item.jobId ? { jobId: item.jobId } : {}),
      ...(item.group ? { group: true as const } : {}),
    }));
  }

  transcript(): string[] {
    return [...this.transcriptState];
  }

  blocks(): FeedBlock[] {
    return this.blockState.map((block) => ({ ...block }));
  }

  lastSync(): SyncState {
    const freshness = this.freshnessView();
    const sync: SyncState = {
      reason: this.syncState.reason,
      conversation: this.syncState.conversation,
      sources: [...this.syncState.sources],
      conflicts: this.syncState.conflicts.map((conflict) => ({ ...conflict })),
    };
    if (this.fallbackText) sync.fallback = this.fallbackText;
    if (freshness.length > 0) sync.freshness = freshness;
    if (this.latest.has("notion") && this.provenanceState.length > 0) {
      sync.provenance = this.provenanceState.map((item) => ({ jobId: item.jobId, sources: item.sources.map((source) => ({ ...source })) }));
    }
    return sync;
  }

  beginOnboarding(): SetupView {
    if (!this.session) {
      const begun = beginOnboarding();
      this.session = begun.session;
      this.transcriptState.push(begun.prompt);
      this.isolate = true;
      this.save();
    }
    return this.setupViewOrThrow();
  }

  attachPreview(kind: "guesty-lite" | "notion", body: string): void {
    this.previewFeeds.push({ kind, body });
  }

  keepSources(saved: readonly SourceClaim[]): string[] {
    this.sourceOrder = saved.map((source) => source.id);
    const next = this.claimSnapshots(saved);
    const changed = next.size !== this.latest.size || [...next].some(([id, snapshot]) => this.latest.get(id) !== snapshot);
    if (changed) {
      const dropped = [...this.latest.keys()].filter((id) => !next.has(id));
      this.latest.clear();
      for (const [id, snapshot] of next) this.latest.set(id, snapshot);
      this.sourceRecords = this.sourceRecords.filter((record) => !dropped.includes(record.kind));
      this.save();
    }
    return this.sourceNames();
  }

  wouldCancel(saved: readonly SourceClaim[]): { checkoutDate: string }[] {
    const now = normalizeSnapshots(this.orderedSnapshots());
    const next = normalizeSnapshots(this.orderedSnapshots(this.claimSnapshots(saved), saved.map((source) => source.id)));
    return this.jobsState
      .filter((job) => !job.canceled && !job.done && !job.started && !this.pinDelivered(job) && !this.beforeToday(job.checkoutDate))
      .filter((job) => listsJob(now, job) && !listsJob(next, job))
      .map((job) => ({ checkoutDate: job.checkoutDate }))
      .sort((a, b) => a.checkoutDate.localeCompare(b.checkoutDate));
  }

  /** Each saved source keeps its own held snapshot when it reads the same link, or else the one read from that link. */
  private claimSnapshots(saved: readonly SourceClaim[]): Map<string, SourceSnapshot> {
    const next = new Map<string, SourceSnapshot>();
    for (const source of saved) {
      const own = this.latest.get(source.id);
      const claimed =
        source.origin === undefined
          ? own
          : own?.origin === source.origin
            ? own
            : [...this.latest.values()].find((snapshot) => snapshot.origin === source.origin);
      if (!claimed) continue;
      next.set(source.id, claimed.sourceId === source.id ? claimed : { ...claimed, sourceId: source.id });
    }
    return next;
  }

  async answerOnboarding(input: { id: string; from: string; text: string }): Promise<SetupResult> {
    if (!this.session) this.beginOnboarding();
    const session = this.session;
    if (!session) return { handled: false, reason: "ignored", sent: [], setup: this.setupViewOrThrow() };
    const from = parsePhone(input.from);
    if (!from || !isScratchTestNumber(from)) return { handled: true, reason: "scratch-only", sent: [], setup: this.setupViewOrThrow() };
    if (this.foreignPhone(from)) return { handled: true, reason: "wrong-tenant", sent: [], setup: this.setupViewOrThrow() };
    if (session.inboundIds.includes(input.id)) return { handled: true, reason: "duplicate", sent: [], setup: this.setupViewOrThrow() };
    const effect = applyOnboardingAnswer(session, { id: input.id, from, text: input.text }, this.onboardingPreview());
    if (effect.pin) this.pin = effect.pin;
    this.session = effect.session;
    this.transcriptState.push(this.redact(`${from}: ${input.text.trim()}`));
    if (effect.prompt !== this.transcriptState[this.transcriptState.length - 1]) this.transcriptState.push(effect.prompt);
    const sent: CleanerText[] = [];
    for (const invite of effect.optIn) {
      const text = await this.emit({ id: `opt-in:${invite.phone}`, to: invite.phone, kind: "opt-in", body: invite.body });
      if (text) sent.push(text);
    }
    if (effect.publish && effect.session.published) this.publishSetup();
    this.save();
    return { handled: true, reason: "onboarding", sent, setup: this.setupViewOrThrow() };
  }

  setupView(): SetupView | undefined {
    if (!this.session) return undefined;
    return this.setupViewOrThrow();
  }

  messagingView(): MessagingView | undefined {
    if (!this.messaging) return undefined;
    const actual = this.messagingMode();
    const excluded = this.excludedPhones();
    const note = messagingNote(this.messaging.requested, actual, this.messaging.capable, excluded);
    return {
      requested: this.messaging.requested,
      actual,
      excluded,
      ...(note ? { note } : {}),
    };
  }

  markReady(): void {
    this.origin = "onboarding";
    this.activated = true;
    this.isolate = true;
    this.cleanerConsent = "in";
    this.everConsented = true;
    this.save();
  }

  async releaseCleanerTexts(): Promise<CleanerText[]> {
    this.deferCleaner = false;
    const sent: CleanerText[] = [];
    const optIn = await this.sendOptIn();
    if (optIn) sent.push(optIn);
    for (const invite of await this.sendGroupInvites()) sent.push(invite);
    if (!this.optedOut) sent.push(...(await this.drainOne()));
    this.save();
    return sent;
  }

  async addTestTurn(input: { checkout: string; checkIn: string }): Promise<{ created: boolean; reason?: "exists" | "times" | "refused" }> {
    const checkout = clockMinutes(input.checkout);
    const checkIn = clockMinutes(input.checkIn);
    if (checkout === undefined || checkIn === undefined) return { created: false, reason: "times" };
    if (!this.scratchReady()) return { created: false, reason: "refused" };
    if (this.jobsState.some((job) => job.id === TEST_TURN_ID || !job.canceled)) return { created: false, reason: "exists" };
    const checkoutDate = localDate(this.now(), this.options.property.timeZone);
    const nextCheckInDate = checkIn > checkout ? checkoutDate : addCalendarDays(checkoutDate, 1);
    this.reconcile([
      {
        id: TEST_TURN_ID,
        departingUid: TEST_TURN_ID,
        arrivingUid: TEST_TURN_NEXT,
        checkInDate: addCalendarDays(checkoutDate, -1),
        checkoutDate,
        nextCheckInDate,
        sameDay: nextCheckInDate === checkoutDate,
        sequence: 1,
        contentHash: `${checkoutDate}|${nextCheckInDate}|${TEST_TURN_NEXT}`,
      },
    ]);
    this.addFact(TEST_TURN_ID, "checkout", checkout);
    this.addFact(TEST_TURN_ID, "checkin", checkIn);
    this.deferCleaner = false;
    if (this.groupChat && !this.ownerOptedOut && this.hostGroup !== "out") {
      this.hostGroup = "in";
      this.hostGroupSaved = true;
    }
    await this.sendHostOptIn();
    await this.sendOptIn();
    // A reset keeps the cleaner's YES, so with it already in the offer goes now, not at the next check (23 Nov Grok run).
    if (this.cleanerConsent === "in") await this.drainOne();
    this.save();
    return { created: true };
  }

  cleanerHasOptedOut(): boolean {
    return this.cleanerConsent === "out";
  }

  async confirmHostTimes(input: { checkout: string; checkIn: string }): Promise<CleanerText[]> {
    if (!this.groupChat) return [];
    const checkout = clockMinutes(input.checkout);
    const checkIn = clockMinutes(input.checkIn);
    if (checkout === undefined || checkIn === undefined) return [];
    return this.setHostTimes({ checkout, checkIn });
  }

  async setHostTimes(input: { checkout: number; checkIn: number; keepCheckIn?: boolean }): Promise<CleanerText[]> {
    if (!this.enabled || !this.everConsented) return [];
    const job = this.timesJob();
    if (!job) return [];
    delete job.usualTimes;
    this.addFact(job.id, "checkout", input.checkout);
    if (job.nextCheckInDate && !(input.keepCheckIn && this.latestFact(job.id, "checkin"))) this.addFact(job.id, "checkin", input.checkIn);
    const sent = this.optedOut || this.problemHold ? [] : await this.drainOne();
    this.save();
    return sent;
  }

  timesTargetId(): string | undefined {
    return this.timesJob()?.id;
  }

  /**
   * The cleaning the host's times are for: the first open one whose checkout day hasn't passed. An old
   * one left untimed is not the one the host is timing (a real host's times would have gone to it,
   * 24 Nov). Nor is one whose door code already went out: its times can't change any more, as
   * setJobTimes says, so a new stay checking out the same day gets them (#323). On one-to-one texts,
   * the host's times answer the question Cleaner Core asked: once the cleaner has a cleaning's offer,
   * the next one's checkout question goes to the host, and the answer is for that next one, not the
   * nearer cleaning whose code hasn't gone out yet. Timing the nearer one left every second
   * back-to-back turnover unasked and never offered. A nearer one that took the usual times is still
   * waiting for the host's own, so it comes first. With none upcoming, the first open one.
   */
  private timesJob(): Job | undefined {
    const open = this.ordered().filter((item) => !item.canceled && !item.declined && !item.done && !item.started && !this.pinDelivered(item));
    const upcoming = open.filter((item) => !this.beforeToday(item.checkoutDate));
    return upcoming.find((item) => item.usualTimes || this.timesAsked(item)) ?? upcoming[0] ?? open[0];
  }

  /** True when the host was asked for a time this cleaning still doesn't have. */
  private timesAsked(job: Job): boolean {
    if (!this.latestFact(job.id, "checkout")) return this.delivery(this.hostCheckoutId(job)) !== undefined;
    if (job.nextCheckInDate && !this.latestFact(job.id, "checkin")) return this.delivery(this.hostCheckInId(job)) !== undefined;
    return false;
  }

  async setOpenTimes(input: { checkout: number; checkIn: number }): Promise<{ timed: number; sent: CleanerText[] }> {
    if (!this.groupChat) return { timed: 0, sent: [] };
    const { checkout, checkIn } = input;
    let timed = 0;
    for (const job of this.ordered()) {
      if (job.canceled || job.declined || job.done || job.started || this.latestFact(job.id, "checkout")) continue;
      this.addFact(job.id, "checkout", checkout);
      if (job.nextCheckInDate) this.addFact(job.id, "checkin", checkIn);
      timed += 1;
    }
    const sent = timed === 0 || this.optedOut || this.problemHold ? [] : await this.drainOne();
    this.save();
    return { timed, sent };
  }

  async setJobTimes(input: { jobId: string; checkout?: number; checkIn?: number }): Promise<{ applied: boolean; reason?: "unknown" | "closed" | "code-sent"; sent: CleanerText[] }> {
    const job = this.jobsState.find((item) => item.id === input.jobId);
    if (!job) return { applied: false, reason: "unknown", sent: [] };
    if (job.canceled || job.declined || job.done || job.started) return { applied: false, reason: "closed", sent: [] };
    if (this.pinDelivered(job)) return { applied: false, reason: "code-sent", sent: [] };
    delete job.usualTimes;
    const before = JSON.stringify([this.latestFact(job.id, "checkout")?.minutes, this.latestFact(job.id, "checkin")?.minutes]);
    if (input.checkout !== undefined) this.addFact(job.id, "checkout", input.checkout);
    if (input.checkIn !== undefined && job.nextCheckInDate) this.addFact(job.id, "checkin", input.checkIn);
    const changed = JSON.stringify([this.latestFact(job.id, "checkout")?.minutes, this.latestFact(job.id, "checkin")?.minutes]) !== before;
    const sent = !changed || !this.enabled || !this.everConsented || this.optedOut || this.problemHold ? [] : await this.drainOne();
    this.save();
    return { applied: true, sent };
  }

  async callOffJob(jobId: string): Promise<{ calledOff: boolean; sent: CleanerText[] }> {
    const job = this.jobsState.find((item) => item.id === jobId);
    if (!job || job.canceled || job.declined || job.done || job.started || this.pinDelivered(job)) return { calledOff: false, sent: [] };
    const status = this.derive(job);
    if (status === "cleared" || status === "in_progress") return { calledOff: false, sent: [] };
    // The same call-off as a stay leaving the calendar: no reminder, door code, or offer follows.
    job.canceled = true;
    job.calledOff = true;
    job.version += 1;
    this.counters.canceled += 1;
    this.tombstones.push({ uid: job.id, version: job.version, contentHash: job.contentHash, calledOff: true });
    this.dropClearance(job.id);
    this.cancelUnsentPin(job.id);
    this.cancelPendingReminders(job.id);
    const draft = this.enabled && !this.optedOut ? this.noticeFor(job) : null;
    const text = draft ? await this.emit(draft) : null;
    this.save();
    return { calledOff: true, sent: text ? [text] : [] };
  }

  moveCheck(input: { jobId: string; date: string; minutes: number }): MoveRefusal | undefined {
    const job = this.jobsState.find((item) => item.id === input.jobId);
    if (!job) return "unknown";
    if (job.canceled || job.done || job.started) return "closed";
    // A cleaning whose code went out ("cleared") can still move until the cleaner starts it.
    const status = this.derive(job);
    if (status === "in_progress") return "closed";
    // The cleaner heard about this cleaning: it was offered, taken, or declined.
    if (!job.announced || !this.latestFact(job.id, "checkout")) return "not-offered";
    if (this.problemHold) return "held";
    if (!this.cleanerRecord() || this.optedOut) return "no-cleaner";
    const refusal = this.moveRefusal(job, input.date, input.minutes, true);
    if (refusal) return refusal;
    if (!job.declined && job.cleanOn?.date === input.date && job.cleanOn.minutes === input.minutes) return "same";
    return undefined;
  }

  async moveCleaning(input: { jobId: string; date: string; minutes: number }): Promise<{ applied: boolean; reason?: MoveRefusal; sent: CleanerText[] }> {
    const reason = this.moveCheck(input);
    if (reason) return { applied: false, reason, sent: [] };
    const job = this.jobsState.find((item) => item.id === input.jobId)!;
    if (this.pinDelivered(job)) {
      // The code already went out. Its round ends: on connected locks the lock sync takes it off now (the
      // cleaning is offered again), and only the cleaner's YES makes a new one, which goes out at the moved
      // start. The guests are still gone, so the clearance stays. Nothing from the old day counts as started.
      job.releaseRound = (job.releaseRound ?? 0) + 1;
      job.movedAfterCode = true;
      delete job.startedAt;
      delete job.arrivalAt;
    }
    // The host's yes puts the cleaner back on a declined cleaning: the update asks them again.
    job.declined = false;
    job.cleanOn = { date: input.date, minutes: input.minutes };
    job.moveRound = (job.moveRound ?? 0) + 1;
    delete job.autoReleasedAt;
    this.cancelPendingReminders(job.id);
    this.cancelUnsentPin(job.id);
    const sent = !this.enabled || !this.everConsented ? [] : await this.drainOne();
    this.save();
    return { applied: true, sent };
  }

  holdNotice(): string | undefined {
    const address = this.options.property.address;
    if (this.holdCause === "cleaner") return cleanerOptOutHold(address, this.helper());
    if (this.holdCause === "owner") return ownerOptOutHoldNote(address, this.helper());
    if (this.holdCause === "injury") return injuryHoldLine(address, this.helper());
    if (this.cleanerConsent === "out") return cleanerOptOutHold(address, this.helper());
    return undefined;
  }

  async resumeJob(): Promise<CleanerText | null> {
    const held = this.problemHold;
    this.problemHold = false;
    this.holdCause = undefined;
    this.heldAt = undefined;
    if (!this.groupChat && !held) return null;
    const text = await this.emit({
      id: `resume:${this.options.property.id}`,
      to: this.owner ?? "",
      kind: "resume",
      body: resumeNote(this.options.property.address),
    });
    this.save();
    return text;
  }

  groupPinSettled(): boolean {
    return this.groupPinTerminal;
  }

  jobOnHold(): boolean {
    return this.problemHold;
  }

  waitingOn(raw: string): boolean {
    const phone = parsePhone(raw);
    if (!phone || phone === this.owner) return false;
    if (phone !== this.cleanerPhone) {
      return this.participantConsent.get(phone) === "pending" && this.delivery(`opt-in:${phone}`) === "sent";
    }
    if (this.awaitingOptIn()) return true;
    if (this.cleanerConsent !== "in") return false;
    if (this.ordered().some((job) => this.derive(job) === "offered")) return true;
    if (this.progressJob()) return true;
    const now = this.now().getTime();
    return this.ordered().some(
      (job) =>
        (job.checklistAskedAt && !job.done && this.checklistWaiting(job)) ||
        (job.done && job.supplyAskedAt && !job.supplyReport && now - Date.parse(job.supplyAskedAt) <= SUPPLY_ANSWER_MS) ||
        (job.arrivalSupplyAskedAt && !job.arrivalSupplyReport && now - Date.parse(job.arrivalSupplyAskedAt) <= SUPPLY_ANSWER_MS),
    );
  }

  consentOf(raw: string): "pending" | "in" | "out" | undefined {
    const phone = parsePhone(raw);
    if (!phone || phone === this.owner) return undefined;
    if (phone === this.cleanerPhone) return this.cleanerConsent;
    return this.participantConsent.get(phone);
  }

  async accountOptIn(raw: string): Promise<CleanerText[]> {
    const phone = parsePhone(raw);
    if (!phone || phone === this.owner) return [];
    if (phone === this.cleanerPhone) {
      if (this.cleanerConsent !== "pending") return [];
      this.cleanerConsent = "in";
    } else {
      if (this.participantConsent.get(phone) !== "pending") return [];
      this.participantConsent.set(phone, "in");
    }
    const sent = await this.drainOne();
    this.save();
    return sent;
  }

  async accountStop(raw: string): Promise<void> {
    const phone = parsePhone(raw);
    if (!phone || phone === this.owner) return;
    if (phone !== this.cleanerPhone) {
      if (this.participantConsent.get(phone) === "out" || !this.participantConsent.has(phone)) return;
      this.participantConsent.set(phone, "out");
      this.save();
      return;
    }
    if (this.cleanerConsent === "out") return;
    this.cleanerConsent = "out";
    if (this.groupChat) this.participantConsent.set(phone, "out");
    if (this.pin) {
      this.problemHold = true;
      this.holdCause = "cleaner";
    }
    if (this.owner && (this.groupChat || this.options.noteHostOnStop)) {
      await this.emit({
        id: `stop-host:account:${this.outboxState.length}`,
        to: this.owner,
        kind: "held",
        body: cleanerOptOutHold(this.options.property.address, this.helper()),
      });
    }
    this.save();
  }

  async accountStart(raw: string): Promise<void> {
    const phone = parsePhone(raw);
    if (!phone) return;
    // A contact is asked again: pending, so their YES to the invite puts them back in.
    if (this.isOutContact(phone)) {
      this.participantConsent.set(phone, "pending");
      this.save();
      return;
    }
    // A one-to-one cleaner comes back in. A group cleaner's START changes nothing today.
    if (phone !== this.cleanerPhone || this.groupChat || this.cleanerConsent !== "out") return;
    this.cleanerConsent = "in";
    this.save();
  }

  private setupViewOrThrow(): SetupView {
    const session = this.session;
    if (!session) throw new Error("Onboarding has not started.");
    return {
      activated: session.activated,
      step: session.step,
      tenantId: session.tenantId,
      address: session.address,
      prompt: session.prompts[session.prompts.length - 1] ?? "",
      prompts: [...session.prompts],
      sealed: session.sealed,
    };
  }

  private onboardingPreview(): OnboardingPreview {
    const snapshots: SourceSnapshot[] = [];
    for (const feed of this.previewFeeds) {
      if (feed.kind === "notion") {
        snapshots.push(readNotionFixture(feed.body));
        continue;
      }
      const read = interpretFeed(feed.body);
      snapshots.push({ kind: "guesty-lite", sourceId: "guesty-lite", tenantId: this.session?.tenantId || this.tenantId, turnovers: read.turnovers, blocks: read.blocks });
    }
    const normalized = normalizeSnapshots(snapshots);
    const stale = snapshots.some((snapshot) => this.isStale(snapshot.fetchedAt));
    const labels = [...new Set(snapshots.map((snapshot) => (snapshot.kind === "notion" ? "Notion" : "Guesty Lite")))];
    return {
      stays: normalized.feed.turnovers.length,
      blocks: normalized.feed.blocks.length,
      stale,
      conflicts: normalized.conflicts.length,
      sourceLabel: labels.length > 0 ? labels.join(" and ") : "No source",
    };
  }

  private publishSetup(): void {
    const session = this.session;
    if (!session || !this.pin || !this.file) return;
    const cleaner = session.people.find((person) => person.role === "cleaner");
    if (!cleaner) return;
    const published = openCleanerCore({
      enabled: this.enabled,
      tenantId: session.tenantId,
      property: {
        id: `prop_${session.tenantId}`,
        address: session.address,
        timeZone: session.timeZone,
        defaultCheckout: session.checkout,
        defaultCheckIn: session.checkIn,
      },
      ownerPhone: session.hostPhone,
      cleaner: { phone: cleaner.phone, approved: true },
      access: fixedCodePort(this.pin),
      hostName: session.nickname,
      consented: true,
      sink: { send() {} },
      now: this.now,
      dataDir: dirname(this.file),
      origin: "onboarding",
      isolate: true,
      quietHours: { from: session.quietFrom, until: session.quietUntil },
    });
    published.markReady();
  }

  private async sendParticipantOptIns(): Promise<CleanerText[]> {
    if (this.messaging?.requested !== "group") return [];
    const sent: CleanerText[] = [];
    for (const person of this.messaging.participants) {
      const phone = parsePhone(person.phone);
      if (!phone || phone === this.owner || phone === this.cleanerPhone || person.approved === false) continue;
      if (this.groupPhones.includes(phone) || this.participantConsent.get(phone) !== "pending") continue;
      if (this.options.optInElsewhere?.(phone)) continue;
      const text = await this.emit({
        id: `opt-in:${phone}`,
        to: phone,
        kind: "opt-in",
        body: schedulerOptInBody(this.hostName, this.options.property.address),
      });
      if (text) sent.push(text);
    }
    return sent;
  }

  private async sendGroupInvites(): Promise<CleanerText[]> {
    if (!this.groupChat || !this.owner || !this.cleanerPhone) return [];
    const sent: CleanerText[] = [];
    for (const extra of this.groupChat.extra ?? []) {
      const phone = parsePhone(extra.phone);
      if (!phone || this.participantConsent.get(phone) !== "pending") continue;
      if (this.options.optInElsewhere?.(phone)) continue;
      const text = await this.emit({
        id: `opt-in:${phone}`,
        to: phone,
        kind: "opt-in",
        body: groupInviteBody(this.groupChat.hostName, this.options.property.address),
      });
      if (text) sent.push(text);
    }
    return sent;
  }

  private async optInParticipant(from: string, id: string): Promise<ReceiveResult> {
    this.participantConsent.set(from, "in");
    this.options.onConsent?.(from, "in");
    this.inboundIds.push(id);
    const sent = await this.drainOne();
    this.save();
    return { handled: true, reason: "opted-in", sent };
  }

  private audience(): { phone: string; role: "owner" | "manager" | "observer" | "cleaner"; consent: "pending" | "in" | "out" }[] {
    const people: { phone: string; role: "owner" | "manager" | "observer" | "cleaner"; consent: "pending" | "in" | "out" }[] = [];
    if (this.owner) people.push({ phone: this.owner, role: "owner", consent: this.everConsented && !this.optedOut ? "in" : "out" });
    if (this.cleanerPhone) people.push({ phone: this.cleanerPhone, role: "cleaner", consent: this.cleanerConsent });
    for (const person of this.messaging?.participants ?? []) {
      const phone = parsePhone(person.phone);
      if (!phone || phone === this.owner || phone === this.cleanerPhone) continue;
      people.push({ phone, role: person.role, consent: this.participantConsent.get(phone) ?? "pending" });
    }
    return people;
  }

  private messagingMode(): "cleaner-only" | "native" | "mirrored" {
    if (!this.messaging || this.messaging.requested !== "group") return "cleaner-only";
    const people = this.audience();
    const pending = people.some((person) => person.consent === "pending");
    if (!pending && this.messaging.capable && people.some((person) => person.consent === "in")) return "native";
    return "mirrored";
  }

  private excludedPhones(): string[] {
    const skipped = this.audience().filter((person) => person.consent !== "in").map((person) => person.phone);
    return [...new Set([...skipped, ...this.groupPhones])];
  }

  private participantRole(phone: string): "owner" | "manager" | "observer" | "cleaner" | undefined {
    return this.audience().find((person) => person.phone === phone)?.role;
  }

  private isExtraParticipant(phone: string): boolean {
    const role = this.participantRole(phone);
    return role === "observer" || role === "manager";
  }

  private foreignPhone(phone: string): boolean {
    if (phone === this.owner || phone === this.cleanerPhone) return false;
    if (isOtherScratchTenantPhone(this.tenantId, phone)) return true;
    if (!this.isolate) return false;
    return SCRATCH_TENANTS.some((tenant) => isTenantPhone(tenant, phone));
  }

  private freshnessView(): SourceFreshness[] {
    const rows: SourceFreshness[] = [];
    for (const snapshot of this.latest.values()) {
      if (snapshot.kind !== "notion") continue;
      const fetchedAt = snapshot.fetchedAt ?? null;
      rows.push({ kind: snapshot.kind, fetchedAt, stale: this.isStale(fetchedAt) });
    }
    return rows;
  }

  /** A read time's freshness by this engine's clock. A missing or unreadable time is "unknown". */
  private freshness(at: string | null | undefined): FreshnessStatus {
    return freshnessOf(at, this.now().getTime(), this.thresholdMs);
  }

  /** Stale unless the read time is known and fresh. */
  private isStale(fetchedAt: string | null | undefined): boolean {
    return this.freshness(fetchedAt) !== "fresh";
  }

  private inQuietHours(): boolean {
    if (!this.quiet) return false;
    const local = new Intl.DateTimeFormat("en-GB", {
      timeZone: this.options.property.timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(this.now());
    const match = /^(\d{2}):(\d{2})$/.exec(local);
    if (!match?.[1] || !match[2]) return false;
    const nowMinutes = Number(match[1]) * 60 + Number(match[2]);
    const from = minutesOf(this.quiet.from);
    const until = minutesOf(this.quiet.until);
    if (from === until) return false;
    if (from < until) return nowMinutes >= from && nowMinutes < until;
    return nowMinutes >= from || nowMinutes < until;
  }

  private syncBlocked(conversation: "closed" | "open"): PollResult | undefined {
    if (!this.enabled) return this.noteSync({ polled: false, reason: "disabled", sent: [], jobs: [], blocks: [] }, conversation);
    if (!this.scratchReady()) return this.noteSync({ polled: false, reason: "scratch-only", sent: [], jobs: this.jobs(), blocks: [] }, conversation);
    if (!this.everConsented) return this.noteSync({ polled: false, reason: "not-consented", sent: [], jobs: [], blocks: [] }, conversation);
    return undefined;
  }

  private noteSync(result: PollResult, conversation: "closed" | "open"): PollResult {
    this.syncState = { reason: result.reason, conversation, sources: this.sourceNames(), conflicts: this.conflictState };
    return result;
  }

  private async applySnapshots(snapshots: readonly SourceSnapshot[], conversation: "closed" | "open"): Promise<PollResult> {
    const started = Date.now();
    for (const snapshot of snapshots) {
      this.latest.set(snapshot.sourceId, snapshot);
      this.rememberSource(snapshot, "ok");
    }
    const freshness = snapshots.map((snapshot) => this.freshness(snapshot.fetchedAt));
    if (freshness.length > 0 && freshness.every((status) => status === "fresh")) this.resolveKind("stale-source");
    const normalized = normalizeSnapshots(this.orderedSnapshots());
    this.conflictState = normalized.conflicts;
    this.provenanceState = normalized.provenance;
    this.fallbackText = undefined;
    this.blockState = normalized.feed.blocks;
    const preserveHostClock = this.watchFreshness && freshness.includes("stale");
    const kept = this.keepJobIds(normalized.feed.turnovers, normalized.provenance);
    this.reconcile(kept.turnovers, preserveHostClock, kept.moved);
    this.learnAliases(kept.uids);
    const settled = await this.settleUncertain();
    const sent = this.optedOut || this.problemHold ? [] : await this.drainOne();
    sent.unshift(...settled);
    this.counters.polls += 1;
    this.counters.pollDurationMs += Math.max(0, Date.now() - started);
    this.maybeScheduledBackup();
      if (!this.optedOut && !this.problemHold) {
      const optIn = await this.sendOptIn();
      if (optIn) sent.push(optIn);
      for (const extra of await this.sendParticipantOptIns()) sent.push(extra);
      for (const invite of await this.sendGroupInvites()) sent.push(invite);
    }
    this.save();
    return this.noteSync({ polled: true, reason: "read", sent, jobs: this.jobs(), blocks: this.blocks() }, conversation);
  }

  private sourceNames(): string[] {
    return this.orderedSnapshots().map((snapshot) => snapshot.sourceId);
  }

  /** Guesty Lite, then the saved calendar links in saved order, then Google, then Notion. */
  private orderedSnapshots(held: ReadonlyMap<string, SourceSnapshot> = this.latest, order: readonly string[] = this.sourceOrder): SourceSnapshot[] {
    const rank = (snapshot: SourceSnapshot) => BOOKING_SOURCE_KINDS.indexOf(snapshot.kind);
    const place = (snapshot: SourceSnapshot) => {
      const index = order.indexOf(snapshot.sourceId);
      return index === -1 ? order.length : index;
    };
    return [...held.values()]
      .map((snapshot, index) => ({ snapshot, index }))
      .sort((a, b) => rank(a.snapshot) - rank(b.snapshot) || place(a.snapshot) - place(b.snapshot) || a.index - b.index)
      .map((item) => item.snapshot);
  }

  private withSync(result: PollResult): PollResult & SyncState {
    return { ...result, ...this.lastSync() };
  }

  private async answer(id: string, from: string, text: string): Promise<ReceiveResult> {
    const job = this.conversationJob();
    if (!job) return this.quietOrGuide(from, id, text);
    const status = this.derive(job);
    const minutes = clockMinutes(text);
    if (this.groupChat && from === this.owner && (status === "discovered" || status === "awaiting_checkin" || status === "offered")) {
      return this.markIgnored(id);
    }
    if (status === "discovered" || status === "awaiting_checkin") {
      if (from !== this.owner) return this.quietOrGuide(from, id, text);
      const chosen = isYes(text) ? (status === "discovered" ? this.defaultCheckout : this.defaultCheckIn) : minutes;
      if (chosen === undefined) return this.markIgnored(id);
      this.addFact(job.id, status === "discovered" ? "checkout" : "checkin", chosen);
      this.inboundIds.push(id);
      const sent = await this.drainOne();
      return { handled: true, reason: "host-time", sent };
    }
    if (status === "offered") {
      if (from === this.owner && minutes !== undefined) {
        this.addFact(job.id, "checkout", minutes);
        this.inboundIds.push(id);
        const sent = await this.drainOne();
        return { handled: true, reason: "host-time", sent };
      }
      const confirmer = this.cleanerRecord()?.phone;
      if (!confirmer || from !== confirmer) return this.quietOrGuide(from, id, text);
      if (isYes(text)) {
        // A YES during a held update answered the old time. The update goes now and asks again.
        if (this.updateHeld(job)) return this.sendUpdateNow(id);
        if (this.stale(job)) return this.quietOrGuide(from, id, text);
        const sent = await this.confirm(job);
        if (sent.length === 0 && !this.confirmSent(job)) return { handled: true, reason: "ignored", sent: [] };
        this.inboundIds.push(id);
        return { handled: true, reason: "scheduled", sent };
      }
      if (isNo(text)) {
        job.declined = true;
        this.inboundIds.push(id);
        return this.reply(confirmer, DECLINED, "declined", "declined", id, job.id);
      }
    }
    return this.quietOrGuide(from, id, text);
  }

  private async sendUpdateNow(id: string): Promise<ReceiveResult> {
    this.sendHeldUpdate = true;
    try {
      const sent = await this.drainOne();
      this.inboundIds.push(id);
      return { handled: true, reason: "ignored", sent };
    } finally {
      this.sendHeldUpdate = false;
    }
  }

  private async confirm(job: Job): Promise<CleanerText[]> {
    if (this.problemHold) return [];
    const checkout = this.latestFact(job.id, "checkout");
    const to = this.cleanerRecord()?.phone;
    if (!checkout || !to) return [];
    const start = this.cleaningStart(job, checkout);
    const when = this.clock(start.date, start.minutes);
    const id = confirmId(job, checkout.minutes);
    const text = await this.emit({
      id,
      jobId: job.id,
      to,
      kind: "confirm",
      body: `Cleaning is scheduled for ${when.day} at ${when.time} at ${this.options.property.address}.`,
    });
    return text ? [text] : [];
  }

  /** The property's opted-in cleaner. No record means cleaner texts stay unsent. */
  private cleanerRecord(): OptedInCleaner | undefined {
    return asOptedInCleaner({
      phone: this.cleanerPhone,
      approved: this.options.cleaner.approved,
      consent: this.cleanerConsent,
    });
  }

  private awaitingOptIn(): boolean {
    return Boolean(this.cleanerPhone && this.cleanerConsent === "pending" && this.delivery(`opt-in:${this.cleanerPhone}`) === "sent");
  }

  private async sendOptIn(): Promise<CleanerText | null> {
    if (this.deferCleaner) return null;
    if (!this.pin || !this.options.cleaner.approved || !this.cleanerPhone || this.cleanerConsent !== "pending") return null;
    if (this.options.optInElsewhere?.(this.cleanerPhone)) return null;
    const id = `opt-in:${this.cleanerPhone}`;
    if (this.delivery(id) === "sent") return null;
    return this.emit({
      id,
      to: this.cleanerPhone,
      kind: "opt-in",
      body: this.cleanerOptInBody(),
    });
  }

  private hostInviteOpen(): boolean {
    if (!this.owner || this.hostGroup !== "pending" || this.ownerOptedOut) return false;
    return this.delivery(`opt-in:${this.owner}`) === "sent";
  }

  private async optInHost(id: string): Promise<ReceiveResult> {
    this.hostGroup = "in";
    this.hostGroupSaved = true;
    this.ownerOptedOut = false;
    this.inboundIds.push(id);
    this.save();
    return { handled: true, reason: "opted-in", sent: [] };
  }

  private async sendHostOptIn(): Promise<CleanerText | null> {
    if (this.groupChat) return null;
    if (!this.owner || this.ownerOptedOut) return null;
    const id = `opt-in:${this.owner}`;
    if (this.delivery(id) === "sent") return null;
    const body = `Hi, this is ${this.hostName} at ${this.options.property.address}. Reply YES to get cleaning texts, or STOP to opt out.`;
    return this.emit({ id, to: this.owner, kind: "opt-in", body });
  }

  private cleanerOptInBody(): string {
    if (this.groupChat && this.cleanerPhone) {
      return groupInviteBody(this.groupChat.hostName, this.options.property.address);
    }
    return this.options.optInBody ?? schedulerOptInBody(this.hostName, this.options.property.address);
  }

  private async optInCleaner(id: string): Promise<ReceiveResult> {
    if (!this.cleanerPhone || this.delivery(`opt-in:${this.cleanerPhone}`) !== "sent" || this.cleanerConsent !== "pending") {
      return this.markIgnored(id);
    }
    this.cleanerConsent = "in";
    this.options.onConsent?.(this.cleanerPhone, "in");
    this.inboundIds.push(id);
    const sent = await this.drainOne();
    this.save();
    return { handled: true, reason: "opted-in", sent };
  }

  private async finish(from: string, id: string): Promise<ReceiveResult & { label?: MessageHandled }> {
    if (this.cleanerConsent !== "in") return this.markIgnored(id);
    if (this.problemHold) return this.guide(from, id);
    const job = this.progressJob();
    if (!job) {
      for (const finished of this.ordered()) {
        if (finished.done && this.pinDelivered(finished)) await this.tellHostDone(finished);
      }
      return this.guide(from, id);
    }
    if (this.options.photosRequired && (job.photos ?? 0) === 0) {
      // The cleaning stays open until a photo arrives.
      const asked = await this.reply(from, PHOTO_FIRST, "next", "ignored", id, job.id);
      if ((asked.sent.length > 0 || this.delivery(`next:${id}`) === "sent") && !this.inboundIds.includes(id)) this.inboundIds.push(id);
      this.save();
      return { ...asked, label: "none" };
    }
    if ((job.checklist?.length ?? 0) > 0 && !job.checklistConfirmedAt) {
      // The cleaning stays open until the cleaner says the checklist is finished.
      job.checklistAskedAt = this.now().toISOString();
      job.checklistAskId = `next:${id}`;
      const asked = await this.reply(from, CHECKLIST_ASK, "next", "ignored", id, job.id);
      if (!this.inboundIds.includes(id)) this.inboundIds.push(id);
      this.save();
      return { ...asked, label: "checklist-asked" };
    }
    return this.markDone(job, from, id);
  }

  /**
   * True while DONE's checklist question is the cleaner's open question. A later offer or opt-in to
   * the cleaner asks its own YES or NO, so the cleaner's reply goes to that one instead.
   */
  private checklistWaiting(job: Job): boolean {
    if (!job.checklistAskedAt) return false;
    const at = job.checklistAskId ? this.outboxState.findIndex((item) => item.id === job.checklistAskId) : -1;
    if (at < 0) return true;
    return !this.outboxState.slice(at + 1).some((item) => item.status === "sent" && item.jobId !== job.id && CLEANER_QUESTIONS.has(item.kind));
  }

  /** The cleaner's YES or NO to DONE's checklist question. */
  private async answerChecklist(job: Job, from: string, id: string, yes: boolean): Promise<ReceiveResult & { label?: MessageHandled }> {
    if (this.inboundIds.includes(id)) return { handled: true, reason: "duplicate", sent: [] };
    // A held cleaning stays open: the question keeps waiting until the host resumes it.
    if (this.problemHold) return this.guide(from, id);
    delete job.checklistAskedAt;
    delete job.checklistAskId;
    if (yes) {
      job.checklistConfirmedAt = this.now().toISOString();
      return this.markDone(job, from, id);
    }
    const replied = await this.reply(from, CHECKLIST_NOT_DONE, "next", "ignored", id, job.id);
    this.inboundIds.push(id);
    this.save();
    return { ...replied, label: "checklist-not-done" };
  }

  /** True when the done text asks about supplies: on, and not already asked after this job's door code. */
  private suppliesAfterDone(job: Job): boolean {
    return Boolean(this.options.supplyAsk && !job.arrivalSupplyAskedAt);
  }

  /** True when the done text asks the cleaner a question: supplies, repairs, or both. */
  private asksAfterDone(job: Job): boolean {
    return Boolean(this.suppliesAfterDone(job) || this.options.repairAsk);
  }

  /** The done text. A group names the cleaner itself, so no first name goes in here. */
  private doneBody(job: Job): string {
    const name = this.groupChat ? undefined : this.options.cleanerName;
    const supplies = this.suppliesAfterDone(job);
    if (this.options.repairAsk) return supplies ? supplyRepairDoneAsk(name) : repairDoneAsk(name);
    return supplies ? SUPPLY_DONE_ASK : "Thanks, cleaning marked done.";
  }

  /** Marks the cleaning done once the cleaner's acknowledgement went out, and tells the host. */
  private async markDone(job: Job, from: string, id: string): Promise<ReceiveResult & { label?: MessageHandled }> {
    const body = this.doneBody(job);
    const result = await this.reply(from, body, "done", "done", id, job.id);
    const acked = result.sent.length > 0 || this.delivery(`done:${id}`) === "sent";
    if (acked) {
      job.started = true;
      job.done = true;
      job.doneAt = this.now().toISOString();
      if (this.asksAfterDone(job) && !job.supplyAskedAt) job.supplyAskedAt = job.doneAt;
      if (!this.inboundIds.includes(id)) this.inboundIds.push(id);
      await this.tellHostDone(job);
    }
    this.save();
    // The job is done only once the cleaner's acknowledgement went out.
    return acked ? result : { ...result, label: "none" };
  }

  /**
   * The finished cleaning whose supplies question this text answers: from the cleaner's own phone,
   * within 12 hours of the question, not yet answered, and not a keyword, YES, DONE, an injury, a
   * plain-language stop, or a code-like text, which keep their own meaning.
   */
  private supplyWaiting(from: string, raw: string): Job | undefined {
    if (!(this.options.supplyAsk || this.options.repairAsk) || !from || from !== this.cleanerPhone || this.cleanerConsent !== "in") return undefined;
    const text = raw.trim();
    if (!text || keywordOf(text) !== undefined || isYes(text) || isDone(text) || isInjuryReport(text) || isPlainLanguageStop(text) || this.looksLikeCode(text)) return undefined;
    // A bare NO while the next cleaning's offer waits declines that offer.
    if (isNo(text) && this.ordered().some((item) => this.derive(item) === "offered")) return undefined;
    const job = [...this.ordered()].reverse().find((item) => item.done && item.supplyAskedAt);
    if (!job || job.supplyReport) return undefined;
    if (this.now().getTime() - Date.parse(job.supplyAskedAt!) > SUPPLY_ANSWER_MS) return undefined;
    return job;
  }

  /** Saves the cleaner's supplies answer, redacted, and thanks them once. */
  private async answerSupplies(job: Job, from: string, id: string, raw: string): Promise<ReceiveResult & { label?: MessageHandled }> {
    if (this.inboundIds.includes(id)) return { handled: true, reason: "duplicate", sent: [] };
    const at = this.now().toISOString();
    const words = raw.trim().toLowerCase().replace(/[^a-z ]+/g, "").trim();
    job.supplyReport = NOTHING_LOW.has(words) ? { none: true, at } : { text: this.noteText(raw), at };
    const replied = await this.reply(from, SUPPLY_NOTED, "next", "ignored", id, job.id);
    this.inboundIds.push(id);
    this.save();
    return { ...replied, label: this.options.repairAsk ? "repair-report" : "supply-report" };
  }

  /**
   * The cleaning whose arrival supplies question this text answers: the same rules as after DONE,
   * within 12 hours of the question. A checklist question waiting for YES or NO keeps a bare NO.
   */
  private arrivalSupplyWaiting(from: string, raw: string): Job | undefined {
    if (!this.options.supplyAsk || !from || from !== this.cleanerPhone || this.cleanerConsent !== "in") return undefined;
    const text = raw.trim();
    if (!text || keywordOf(text) !== undefined || isYes(text) || isDone(text) || isInjuryReport(text) || isPlainLanguageStop(text) || this.looksLikeCode(text)) return undefined;
    if (isNo(text) && this.ordered().some((item) => this.derive(item) === "offered" || (item.checklistAskedAt && !item.done && this.checklistWaiting(item)))) return undefined;
    const job = [...this.ordered()].reverse().find((item) => item.arrivalSupplyAskedAt);
    if (!job || job.arrivalSupplyReport || job.canceled) return undefined;
    if (this.now().getTime() - Date.parse(job.arrivalSupplyAskedAt!) > SUPPLY_ANSWER_MS) return undefined;
    return job;
  }

  /** Saves the cleaner's answer to the arrival supplies question, redacted, and thanks them once. */
  private async answerArrivalSupplies(job: Job, from: string, id: string, raw: string): Promise<ReceiveResult & { label?: MessageHandled }> {
    if (this.inboundIds.includes(id)) return { handled: true, reason: "duplicate", sent: [] };
    const at = this.now().toISOString();
    const words = raw.trim().toLowerCase().replace(/[^a-z ]+/g, "").trim();
    job.arrivalSupplyReport = NOTHING_LOW.has(words) ? { none: true, at } : { text: this.noteText(raw), at };
    // An answer counts as the cleaner having started.
    if (!job.startedAt && !job.done) job.startedAt = at;
    const replied = await this.reply(from, SUPPLY_NOTED, "next", "ignored", id, job.id);
    this.inboundIds.push(id);
    this.save();
    return { ...replied, label: "supply-report" };
  }

  /** Supply Core's question, once per job, right after the door code, when the host chose to ask on arrival. */
  private async sendArrivalSupplyAsk(job: Job): Promise<CleanerText[]> {
    const to = this.cleanerRecord()?.phone;
    if (!this.options.supplyAsk || !this.options.supplyAskOnArrival || !to) return [];
    const id = `supply-ask:${job.id}`;
    if (this.delivery(id) === "sent") return [];
    const text = await this.emit({
      id,
      jobId: job.id,
      to,
      kind: "supply-ask",
      body: SUPPLY_ARRIVAL_ASK,
      afterSend: () => {
        job.arrivalSupplyAskedAt = this.now().toISOString();
      },
    });
    return text ? [text] : [];
  }

  /** The cleaning in progress: the code went to the cleaner and it isn't done, called off, or declined. */
  private progressJob(): Job | undefined {
    const live = this.ordered().filter((item) => !item.done && !item.canceled && !item.declined && this.pinDelivered(item));
    // A set-aside cleaning yields to a newer one whose code went out, and still takes a late DONE before that.
    return live.find((item) => !this.setAside(item)) ?? live[0];
  }

  /**
   * A cleaning whose door code went out, with no START or DONE, that a newer cleaning has replaced
   * (#323): another cleaning, not called off or declined, has its checkout time and either cleans the
   * same day, or a later day once this one's day has passed. It isn't the newer one's own earlier
   * code: a cleaning whose code went out later than this one's doesn't replace it. A cleaning from
   * today is never set aside by a later day's, because the cleaner may still be at work.
   */
  private setAside(job: Job): boolean {
    if (job.done || job.started || job.canceled || job.declined || !this.pinDelivered(job)) return false;
    const day = this.cleaningDay(job);
    const dayPassed = this.beforeToday(day);
    const sent = this.pinSentAt(job);
    return this.jobsState.some((other) => {
      if (other.id === job.id || other.canceled || other.declined || !this.latestFact(other.id, "checkout")) return false;
      const otherDay = this.cleaningDay(other);
      if (otherDay !== day && !(dayPassed && otherDay > day)) return false;
      if (!this.pinDelivered(other)) return true;
      return this.pinSentAt(other) > sent;
    });
  }

  /** Where this cleaning's sent door-code text sits in the outbox, or -1. */
  private pinSentAt(job: Job): number {
    const key = this.pinKey(job);
    return key ? this.outboxState.findIndex((item) => item.id === key && item.status === "sent") : -1;
  }

  /**
   * Records a cleaner text during the cleaning: its saved photos, the start time on the first photo
   * or other message, and, with supply notes on, that message as a redacted note. A keyword (YES, NO,
   * DONE, STOP, START, HELP) or an injury report is not a message here and changes nothing.
   */
  private noteProgress(job: Job, input: InboundText): void {
    const text = input.text.trim();
    const words = text.length > 0 && !isCleanerKeyword(text) && !isInjuryReport(text) && !isPlainLanguageStop(text);
    let changed = false;
    // Every attachment counts as sent, so a failed download (no Twilio login, too big, too slow, an
    // unlisted type) never traps the cleaner at the photo rule. Saved ones are counted apart.
    if ((input.media ?? 0) > 0) {
      job.photos = (job.photos ?? 0) + (input.media ?? 0);
      changed = true;
    }
    if ((input.photos ?? 0) > 0) {
      job.photosSaved = (job.photosSaved ?? 0) + (input.photos ?? 0);
      changed = true;
    }
    if (!job.startedAt && (words || (input.media ?? 0) > 0)) {
      job.startedAt = this.now().toISOString();
      changed = true;
    }
    if (this.options.supplyNotes && words) {
      job.notes = [...(job.notes ?? []), this.noteText(text)].slice(-MAX_NOTES);
      changed = true;
    }
    if (changed) this.save();
  }

  /** A job note: the door code and every run of 4 or more digits, even split by spaces or dashes, redacted. */
  private noteText(text: string): string {
    const redacted = redactDigitRuns(this.redact(text));
    return redacted.trim().slice(0, MAX_NOTE);
  }

  private cleanerStep(): CleanerStep {
    if (this.problemHold) return "on-hold";
    const progress = this.progressJob();
    if (progress && !this.setAside(progress)) return "in-progress";
    // The next cleaning, not a past one nobody timed or took, nor one set aside. An earlier finished cleaning never hides it.
    const open = this.ordered().filter((item) => !item.done && !item.canceled && !item.declined && !this.setAside(item));
    const next = open.find((item) => !this.beforeToday(this.cleaningDay(item))) ?? open[0];
    const status = next ? this.derive(next) : undefined;
    if (status === "offered") return "needs-yes";
    if (status === "confirmed" || status === "awaiting_departure") return "waiting-for-guests";
    if (progress) return "in-progress";
    const finished = this.ordered().some((item) => item.done && !item.canceled && !item.declined && this.pinDelivered(item));
    if (!next || finished) return "already-done";
    return "waiting-for-code";
  }

  private async guide(from: string, id: string): Promise<ReceiveResult> {
    const result = await this.reply(from, cleanerNextStep(this.cleanerStep()), "next", "ignored", id);
    if (result.sent.length > 0 || this.delivery(`next:${id}`) === "sent") {
      if (!this.inboundIds.includes(id)) this.inboundIds.push(id);
    }
    this.save();
    return result;
  }

  private async quietOrGuide(from: string, id: string, text: string): Promise<ReceiveResult> {
    if (from === this.cleanerPhone && this.cleanerConsent === "in" && keywordOf(text) !== "help") {
      // A photo, with or without words, never gets the guide. Grok reads it as a message.
      if (this.withMedia.has(id) && !isCleanerKeyword(text)) return this.markIgnored(id);
      // Grok reads a text that isn't a keyword and decides what happens next. Only the cleaner can
      // take an offer or finish a cleaning, so the guide to YES or DONE still goes in those steps.
      if (this.options.grokReadsMessages && !isCleanerKeyword(text)) {
        const step = this.cleanerStep();
        if (step !== "needs-yes" && step !== "in-progress") return this.markIgnored(id);
      }
      return this.guide(from, id);
    }
    return this.markIgnored(id);
  }

  private async tellHostDone(job: Job): Promise<void> {
    if (!this.owner) return;
    const draft: Draft = {
      id: `done-host:${job.id}`,
      jobId: job.id,
      to: this.owner,
      kind: "done",
      body: hostDoneLine(this.options.property.address),
    };
    // The landlord's done line goes into the group too. It stays one-to-one when the group can't be made.
    if (this.routesToGroup(draft) && (await this.emitRouted(draft)) !== undefined) return;
    await this.emitOne(draft);
  }

  private async clearDeparture(id: string): Promise<ReceiveResult> {
    // The next confirmed job, or else the last started or finished one, so a failed code text can still be resent.
    const job = this.codeJob();
    if (!job || this.stale(job) || !this.confirmSent(job)) return this.markIgnored(id);
    this.recordClearance(job);
    this.inboundIds.push(id);
    this.save();
    if (this.halt === "before-pin") throw new HaltError("before-pin");
    const sent = await this.deliverPin(job);
    this.save();
    return { handled: true, reason: "departure", sent };
  }

  private async moveCheckout(id: string, from: string, text: string): Promise<ReceiveResult | undefined> {
    if (this.groupChat) return undefined;
    if (!this.pin || from !== this.owner) return undefined;
    const job = this.releaseJob();
    const minutes = clockMinutes(text);
    const checkout = job ? this.latestFact(job.id, "checkout") : undefined;
    if (!job || minutes === undefined || !checkout || minutes <= checkout.minutes) return undefined;
    this.addFact(job.id, "checkout", minutes);
    job.started = false;
    job.done = false;
    this.dropClearance(job.id);
    this.cancelUnsentPin(job.id);
    this.inboundIds.push(id);
    const sent = await this.drainOne();
    this.save();
    return { handled: true, reason: "host-time", sent };
  }

  /**
   * The cleaning's door window: checkout to the next guests' check-in (their confirmed time, else the
   * property's usual one), or with no next booking to the end of the day after checkout. Once the host cleared
   * the guests, it starts at that moment when that's earlier than checkout (the cleaner may come early).
   */
  private codeWindow(job: Job): { from: string; until: string } | undefined {
    const checkout = this.latestFact(job.id, "checkout");
    if (!checkout) return undefined;
    const checkin = job.nextCheckInDate ? (this.latestFact(job.id, "checkin")?.minutes ?? this.defaultCheckIn) : undefined;
    const window = cleaningWindow({
      checkoutDate: job.checkoutDate,
      checkoutTime: hm(checkout.minutes),
      nextCheckInDate: job.nextCheckInDate,
      ...(checkin !== undefined ? { nextCheckInTime: hm(checkin) } : {}),
      timeZone: this.options.property.timeZone,
    });
    // A moved cleaning's code works from its moved start to the end of that day, and never past the next check-in.
    if (job.cleanOn) {
      const zone = this.options.property.timeZone;
      const from = new Date(Date.parse(zonedInstant(job.cleanOn.date, hm(job.cleanOn.minutes), zone))).toISOString();
      const dayEnd = Date.parse(zonedInstant(addCalendarDays(job.cleanOn.date, 1), "00:00", zone));
      return { from, until: new Date(Math.min(dayEnd, Date.parse(window.until))).toISOString() };
    }
    const cleared = [...this.clearances].reverse().find((item) => item.jobId === job.id && item.minutes === checkout.minutes);
    if (cleared?.at && Date.parse(cleared.at) < Date.parse(window.from)) return { from: new Date(Date.parse(cleared.at)).toISOString(), until: window.until };
    return window;
  }

  /**
   * On connected locks a hold revokes the cleaner's code. Each cleaning not finished then goes out
   * only on the host's "guests have left", never on its own; a code already sent is gone, so its
   * clearance is dropped and the release makes and sends a new one. Runs once per hold.
   */
  lockHeld(): void {
    if (!this.problemHold) return;
    if (this.heldAt) return;
    this.heldAt = this.now().toISOString();
    for (const job of this.jobsState) {
      if (job.done || job.canceled || job.declined) continue;
      const status = this.derive(job);
      if (!CODE_STATUSES.has(status)) continue;
      job.autoReleaseOff = true;
      if (this.pinDelivered(job)) {
        job.releaseRound = (job.releaseRound ?? 0) + 1;
        job.started = false;
        this.dropClearance(job.id);
      }
    }
    this.save();
  }

  /**
   * The checkout-time release (codeAtCheckout), for each cleaning the cleaner said YES to: an hour
   * before checkout, the host hears when the code goes out; at checkout, the guests count as gone and
   * the code goes out through the same release as the host's "guests have left", with every other
   * check (approval, opt-in, stale feed, holds, channel). The host hears it went. With a lock offline,
   * or after a hold, nothing goes and the host's yes is needed, as today.
   */
  async checkoutRelease(): Promise<CleanerText[]> {
    if (!this.enabled || this.optedOut || this.problemHold || !this.pin || !this.cleanerPhone) return [];
    if (this.options.codeAtCheckout?.() !== "on") return [];
    const now = this.now().getTime();
    const sent: CleanerText[] = [];
    for (const job of this.ordered()) {
      if (job.autoReleaseOff || job.usualTimes || job.canceled || job.declined || job.done || job.started) continue;
      const status = this.derive(job);
      if (status !== "confirmed" && status !== "awaiting_departure") continue;
      const checkout = this.latestFact(job.id, "checkout");
      if (!checkout || this.stale(job) || !this.confirmSent(job)) continue;
      // A moved cleaning's code goes at its moved start, never at checkout.
      const start = this.cleaningStart(job, checkout);
      const at = Date.parse(zonedInstant(start.date, hm(start.minutes), this.options.property.timeZone));
      const time = this.clock(start.date, start.minutes).time;
      if (now < at - 60 * 60_000) continue;
      if (now < at) {
        if (job.cleanOn) this.keepHostNote(`host:code-at-move-soon:${job.id}:${job.moveRound ?? 0}`, `The cleaner's code goes out at the moved start, ${time}. If something changed, say pause.`);
        else this.keepHostNote(`host:code-at-checkout-soon:${job.id}:${checkout.minutes}:${checkout.version}`, `The cleaner's code goes out at checkout, ${time}. If the guests are staying late, say pause.`);
        continue;
      }
      this.recordClearance(job);
      job.autoReleasedAt = this.now().toISOString();
      const texts = await this.deliverPin(job);
      sent.push(...texts);
      if (this.pinDelivered(job)) {
        const who = this.options.cleanerLabel?.trim() || this.options.cleanerName?.trim() || "the cleaner";
        this.keepHostNote(`host:code-at-checkout:${job.id}:${checkout.minutes}:${checkout.version}`, `Sent ${who} the code for the ${time} turnover. Say pause if the guests are still there.`);
      } else {
        // Nothing went (a refusal, a hold): the release waits for the host again.
        delete job.autoReleasedAt;
      }
    }
    this.save();
    return sent;
  }

  async movedRelease(): Promise<CleanerText[]> {
    if (!this.enabled || this.optedOut || this.problemHold || !this.pin || this.groupPinTerminal) return [];
    const sent: CleanerText[] = [];
    for (const job of this.ordered()) {
      if (!job.cleanOn || this.beforeMovedStart(job)) continue;
      const key = this.pinKey(job);
      if (!key || this.delivery(key) === "sent" || this.delivery(key) === "canceled") continue;
      sent.push(...(await this.deliverPin(job)));
    }
    if (sent.length > 0) this.save();
    return sent;
  }

  /**
   * While a turnover is paused on connected locks, a host note every 30 minutes asks whether the
   * guests have left. It turns urgent when the next check-in is less than three hours away (the time
   * a turnover needs). Sends no text and no code.
   */
  pausedReminders(): void {
    if (!this.problemHold || !this.heldAt) return;
    const now = this.now().getTime();
    const slot = Math.floor((now - Date.parse(this.heldAt)) / (30 * 60_000));
    if (slot < 1) return;
    const who = this.options.cleanerLabel?.trim() || this.options.cleanerName?.trim() || "the cleaner";
    for (const job of this.ordered()) {
      if (!job.autoReleaseOff || job.done || job.canceled || job.declined) continue;
      const checkin = job.nextCheckInDate ? this.latestFact(job.id, "checkin") : undefined;
      const next = checkin && job.nextCheckInDate ? Date.parse(zonedInstant(job.nextCheckInDate, hm(checkin.minutes), this.options.property.timeZone)) : undefined;
      const atRisk = next !== undefined && next - now < 3 * 60 * 60_000;
      const base = `The turnover at ${this.options.property.address} is still paused. Once the guests have left, tell me and I'll send ${who} a new code.`;
      const text = atRisk ? `${base} The next guests check in at ${this.clock(job.nextCheckInDate!, checkin!.minutes).time}, so time for the cleaning is getting short.` : base;
      this.keepHostNote(`host:paused:${job.id}:${this.heldAt}:${slot}`, text);
    }
  }

  /**
   * The codes Cleaner Core wants on a connected lock now: the cleaner's own, for each cleaning they
   * said YES to that isn't called off, declined, finished, or held, while they're approved and opted in.
   * Everything else is revoked by the hub's sync. Never a code: only who, which job and when.
   */
  wantedCodes(): { jobId: string; person: string; window: { from: string; until: string } }[] {
    const person = this.cleanerPhone;
    if (!person || !this.options.cleaner.approved || this.cleanerConsent !== "in" || this.optedOut || this.problemHold) return [];
    const wanted: { jobId: string; person: string; window: { from: string; until: string } }[] = [];
    for (const job of this.jobsState) {
      if (!CODE_STATUSES.has(this.derive(job))) continue;
      const window = this.codeWindow(job);
      if (window) wanted.push({ jobId: job.id, person, window });
    }
    return wanted;
  }

  /**
   * Asks for door access for the cleaner during this cleaning's window. A refusal sends nothing, is
   * not retried here, and gives the host one note per job and reason.
   */
  private async requestAccess(job: Job): Promise<{ code: string; lockLocation?: string; doors?: { door: string; code: string }[] } | undefined> {
    const checkout = this.latestFact(job.id, "checkout");
    // deliverPin reaches here only with a checkout fact (pinKey needs one), so this guard never drops a release silently.
    if (!this.access || !this.cleanerPhone || !checkout) return undefined;
    const window = this.codeWindow(job);
    if (!window) return undefined;
    const grant = await this.access.request({ person: this.cleanerPhone, window, purpose: "cleaning", jobId: job.id });
    // A connected lock's notes (a backup code, the saved code instead) go to the host once each. They never hold a code.
    for (const note of grant.notes ?? []) this.keepHostNote(`host:${note.id}`, note.text);
    const shaped = (code: string) => /^\d{4,8}$/.test(code);
    if (grant.ok && shaped(grant.code) && (grant.doors ?? []).every((door) => shaped(door.code))) {
      return { code: grant.code, ...(grant.lockLocation ? { lockLocation: grant.lockLocation } : {}), ...(grant.doors && grant.doors.length > 1 ? { doors: grant.doors } : {}) };
    }
    const reason = grant.ok ? "sealed" : grant.reason;
    this.keepHostNote(`host:access-refused:${job.id}:${reason}`, this.options.accessRefused?.[reason] ?? (reason === "window-over" ? DOOR_WINDOW_OVER : DOOR_NOT_OPENED));
    this.save();
    return undefined;
  }

  private async deliverPin(job: Job): Promise<CleanerText[]> {
    if (!this.pin || !this.cleanerPhone || this.optedOut || this.stale(job) || job.canceled || job.declined) return [];
    // Only the cleaner's YES to this cleaning, at its current time and move round, lets its code go.
    if (!this.confirmSent(job)) return [];
    // A moved cleaning's code never goes before its moved start. The next check after it sends it.
    if (this.beforeMovedStart(job)) return [];
    const key = this.pinKey(job);
    if (!key) return [];
    const sent: CleanerText[] = [];
    if (!this.options.cleaner.approved || this.cleanerConsent !== "in") {
      if (this.cleanerConsent === "out" && this.options.cleaner.approved && this.owner && !this.groupPhones.includes(this.owner)) {
        const held = await this.emit({
          id: `pin-held:${key}`,
          jobId: job.id,
          to: this.owner,
          kind: "pin-held",
          body: optedOutCodeLine(),
        });
        if (held) sent.push(held);
      }
      this.dropClearance(job.id);
      return sent;
    }
    if (this.delivery(key) !== "sent" && this.sourceFeedStale()) {
      const alert = await this.alertStale();
      return alert ? [alert] : [];
    }
    if (this.problemHold || this.groupPinTerminal) return sent;
    if (this.delivery(key) !== "sent" && this.pin) {
      const route = this.groupChat ? codeRoute(this.groupSeats()) : "private";
      if (route === "held") return sent;
      // Every check above has passed. Only now is door access asked for, for the cleaner, for this cleaning.
      const grant = await this.requestAccess(job);
      if (!grant) return sent;
      const pin = grant.code;
      // The granted code is the one the leak checks guard from here on: a code saved again since this
      // engine opened would otherwise reach the transcript and outbox unredacted.
      this.pin = pin;
      const lockLocation = grant.lockLocation?.trim() || undefined;
      // The host's note rides on the door code, so the cleaner reads it as the cleaning starts.
      const body = withHostNote(doorCodeBody(this.options.property.address, pin, lockLocation, grant.doors), this.options.cleaningNote);
      const addressed = addressCleaner(this.cleanerRecord(), { kind: "pin", body });
      if (!addressed) return sent;
      let text: CleanerText | null = null;
      let grouped = false;
      if (this.pinChannel() === "group") {
        await this.ensureIntro();
        const audience = this.groupAudience();
        text = await this.emitOne({
          id: key,
          jobId: job.id,
          to: addressed.to,
          kind: "pin",
          body: withHostNote(groupDoorCodeBody(this.options.property.address, pin, this.groupChat!.cleanerName, lockLocation, grant.doors), this.options.cleaningNote),
          channel: "group",
          audience,
        });
        // Only a group that was never confirmed falls back, to the cleaner alone. A failed or uncertain post goes to review.
        grouped = text !== null || this.delivery(key) !== undefined || Boolean(this.options.holdSends?.());
      }
      if (!grouped) {
        text = await this.emit({
          id: key,
          jobId: job.id,
          to: addressed.to,
          kind: "pin",
          body: addressed.body,
        });
      }
      if (text) sent.push(text);
      if (this.delivery(key) === "sent") sent.push(...(await this.sendChecklist(job)), ...(await this.sendArrivalSupplyAsk(job)));
    }
    if (this.groupChat && this.groupPinTerminal && this.delivery(key) !== "sent") return sent;
    if (this.delivery(key) === "failed" && this.owner && !this.groupPhones.includes(this.owner)) {
      const failed = await this.emit({
        id: `pin-failed:${key}`,
        jobId: job.id,
        to: this.owner,
        kind: "pin-failed",
        body: this.options.pinFailedBody ?? PIN_FAILED_BODY,
      });
      if (failed) sent.push(failed);
    }
    if (this.delivery(key) === "sent" && this.owner && !this.groupPhones.includes(this.owner)) {
      const notice = await this.emit({
        id: `pin-notice:${key}`,
        jobId: job.id,
        to: this.owner,
        kind: "pin-notice",
        body: this.options.pinSentBody ?? "Door code sent to the cleaner.",
      });
      if (notice) sent.push(notice);
    }
    return sent;
  }

  /** The saved checklist, privately to the cleaner, once per job, right after the door code went. */
  private async sendChecklist(job: Job): Promise<CleanerText[]> {
    const checklist = this.options.checklist;
    const to = this.cleanerRecord()?.phone;
    if (!checklist || checklist.items.length === 0 || !to) return [];
    const id = `checklist:${job.id}`;
    if (this.delivery(id) === "sent") return [];
    const items = [...checklist.items];
    const text = await this.emit({
      id,
      jobId: job.id,
      to,
      kind: "checklist",
      body: checklistBody(checklist.name, items),
      afterSend: () => {
        job.checklist = items;
      },
    });
    return text ? [text] : [];
  }

  /**
   * A stay read under another source's UID keeps the job it already has, so the host's times and the
   * cleaner's YES stay and nobody gets a cancel and a new offer. That happens when calendars are
   * reordered or a duplicate calendar is removed. A job matches only the same booking: one of the
   * merged stay's source UIDs is one the job was already read under (its aliases). A different booking
   * on the same day is a new job, because a calendar date never confirms a time. A called-off job is
   * never taken over.
   */
  private keepJobIds(turnovers: Turnover[], provenance: JobProvenance[]): { turnovers: Turnover[]; moved: Set<string>; uids: Map<string, string[]> } {
    const uidsOf = (turnover: Turnover) => provenance.find((item) => item.jobId === turnover.id)?.sources.map((source) => source.uid) ?? [turnover.id];
    const owner = new Map<string, Job>();
    for (const job of this.jobsState) {
      if (job.canceled) continue;
      for (const uid of aliasesOf(job)) if (!owner.has(uid)) owner.set(uid, job);
    }
    const ids = new Set(turnovers.map((turnover) => turnover.id));
    const claimed = new Set(this.jobsState.filter((job) => ids.has(job.id)).map((job) => job.id));
    const rename = new Map<string, string>();
    for (const turnover of turnovers) {
      if (claimed.has(turnover.id)) continue;
      const match = uidsOf(turnover)
        .map((uid) => owner.get(uid))
        .find((job): job is Job => job !== undefined && !claimed.has(job.id));
      if (!match) continue;
      claimed.add(match.id);
      rename.set(turnover.id, match.id);
    }
    const uids = new Map(turnovers.map((turnover) => [rename.get(turnover.id) ?? turnover.id, uidsOf(turnover)] as const));
    if (rename.size === 0) return { turnovers, moved: new Set(), uids };
    const mapped = turnovers.map((turnover) => {
      const id = rename.get(turnover.id) ?? turnover.id;
      const arrivingUid = turnover.arrivingUid === null ? null : (rename.get(turnover.arrivingUid) ?? turnover.arrivingUid);
      return {
        ...turnover,
        id,
        departingUid: id === turnover.id ? turnover.departingUid : id,
        arrivingUid,
        contentHash: `${turnover.checkoutDate}|${turnover.nextCheckInDate ?? ""}|${arrivingUid ?? ""}`,
      };
    });
    return { turnovers: mapped, moved: new Set(rename.values()), uids };
  }

  /** A live job learns every source UID its booking was just read under. */
  private learnAliases(uids: Map<string, string[]>): void {
    for (const job of this.jobsState) {
      const seen = uids.get(job.id);
      if (!seen || job.canceled) continue;
      job.aliases = [...new Set([...aliasesOf(job), ...seen])];
    }
  }

  private reconcile(turnovers: Turnover[], preserveHostClock = false, moved: ReadonlySet<string> = new Set()): void {
    const seen = new Set<string>();
    for (const turnover of turnovers) {
      seen.add(turnover.id);
      const tomb = [...this.tombstones].reverse().find((item) => item.uid === turnover.id);
      const existing = this.jobsState.find((job) => job.id === turnover.id);
      if (!existing) {
        // A stay that left the calendar and comes back brings its cleaning back (#324), except one the
        // host called off on the same checkout date, and one whose checkout day has passed.
        if (tomb?.calledOff && tomb.contentHash.startsWith(`${turnover.checkoutDate}|`)) continue;
        if (tomb && turnover.contentHash === tomb.contentHash && this.beforeToday(turnover.checkoutDate)) continue;
        this.jobsState.push({
          id: turnover.id,
          departingUid: turnover.departingUid,
          arrivingUid: turnover.arrivingUid,
          ...(turnover.checkInDate ? { checkInDate: turnover.checkInDate } : {}),
          checkoutDate: turnover.checkoutDate,
          nextCheckInDate: turnover.nextCheckInDate,
          sameDay: turnover.sameDay,
          version: (tomb?.version ?? 0) + 1,
          sourceSequence: turnover.sequence,
          contentHash: turnover.contentHash,
          canceled: false,
          declined: false,
          announced: null,
          started: false,
          done: false,
        });
        continue;
      }
      // The host called this stay off while the calendar still showed it. A new next booking doesn't bring it back; a new checkout date does.
      if (existing.canceled && existing.calledOff && turnover.checkoutDate === existing.checkoutDate) continue;
      // A stay that left the calendar and comes back unchanged brings its cleaning back (#324): the stay is
      // real again. Below, its version goes up, so the cleaner gets a new offer and says YES again, and the
      // host's times stay. A cleaning whose checkout day has passed stays off: nobody is asked about a past day.
      if (existing.canceled && turnover.contentHash === existing.contentHash && this.beforeToday(existing.checkoutDate)) continue;
      // Sequence numbers from different sources don't compare, so a stay taken over from another UID skips this.
      if (!moved.has(existing.id) && turnover.sequence < existing.sourceSequence) continue;
      // The stay's check-in is not part of the content hash, so it is kept up to date here.
      if (turnover.checkInDate) existing.checkInDate = turnover.checkInDate;
      if (preserveHostClock && this.latestFact(existing.id, "checkout")) {
        existing.sourceSequence = Math.max(existing.sourceSequence, turnover.sequence);
        continue;
      }
      if (turnover.contentHash === existing.contentHash && !existing.canceled) {
        existing.sourceSequence = Math.max(existing.sourceSequence, turnover.sequence);
        continue;
      }
      const checkoutDateChanged = existing.checkoutDate !== turnover.checkoutDate;
      const checkInDateChanged = existing.nextCheckInDate !== turnover.nextCheckInDate;
      const oldCheckout = existing.checkoutDate;
      existing.arrivingUid = turnover.arrivingUid;
      existing.checkoutDate = turnover.checkoutDate;
      existing.nextCheckInDate = turnover.nextCheckInDate;
      existing.sameDay = turnover.sameDay;
      existing.contentHash = turnover.contentHash;
      existing.sourceSequence = turnover.sequence;
      existing.version += 1;
      if (existing.canceled) {
        // Back from canceled: an earlier offer or YES doesn't count, so the cleaner is asked again (#324).
        existing.returnRound = (existing.returnRound ?? 0) + 1;
        existing.announced = null;
      }
      existing.canceled = false;
      delete existing.calledOff;
      // A moved cleaning was moved inside the old stay's gap: a new date drops it, and the cleaner is asked again.
      if ((checkoutDateChanged || checkInDateChanged) && existing.cleanOn) this.dropMove(existing);
      if (checkoutDateChanged) {
        this.clearHostTime(existing.id, "checkout", oldCheckout);
        this.dropClearance(existing.id);
        existing.started = false;
        existing.done = false;
        this.cancelUnsentPin(existing.id);
      }
      if (checkInDateChanged) this.clearHostTime(existing.id, "checkin", oldCheckout);
      this.cancelPendingReminders(existing.id);
    }
    for (const job of this.jobsState) {
      if (seen.has(job.id) || job.canceled) continue;
      // A calendar read covers a window of days. A job that is under way, finished, or past
      // simply left that window, so it is kept as it is and nobody is told it was called off.
      if (job.done || job.started || this.pinDelivered(job) || this.beforeToday(job.checkoutDate)) continue;
      job.canceled = true;
      job.version += 1;
      this.counters.canceled += 1;
      this.tombstones.push({ uid: job.id, version: job.version, contentHash: job.contentHash });
      this.dropClearance(job.id);
      this.cancelUnsentPin(job.id);
      this.cancelPendingReminders(job.id);
    }
  }

  private async drainOne(): Promise<CleanerText[]> {
    if (this.optedOut || this.problemHold) return [];
    // A job text posted to the group carries a due intro. An intro still due after it goes alone.
    const rest = await this.drainJobs();
    const intro = await this.ensureIntro();
    if (intro) this.pendingIntros = this.pendingIntros.filter((item) => item !== intro);
    return intro ? [intro, ...rest] : rest;
  }

  private async drainJobs(): Promise<CleanerText[]> {
    for (const job of this.ordered()) {
      if (job.declined) continue;
      if (job.canceled) {
        const draft = this.noticeFor(job);
        if (!draft) continue;
        const text = await this.emit(draft);
        return text ? [text] : [];
      }
      const status = this.derive(job);
      if (status === "confirmed" || status === "awaiting_departure" || status === "cleared" || status === "in_progress" || status === "done") continue;
      // A cleaning whose checkout day has passed gets no new offer or update, and must not hold back the
      // offers after it (a real host's later offers waited behind one with no times, 24 Nov). A moved
      // cleaning counts from its moved day, so its update still goes after its checkout day passed.
      if (this.beforeToday(this.cleaningDay(job))) continue;
      const draft = this.noticeFor(job);
      if (!draft) return [];
      if ((draft.kind === "offer" || draft.kind === "corrected" || draft.kind === "held") && this.sourceFeedStale()) {
        const alert = await this.alertStale();
        return alert ? [alert] : [];
      }
      const text = await this.emit(draft);
      return text ? [text] : [];
    }
    return [];
  }

  private noticeFor(job: Job): Draft | null {
    if (!this.owner) return null;
    if (job.canceled) {
      if (!this.toldOwner(job.id)) return null;
      const id = `cancel:${job.id}:v${job.version}`;
      if (this.delivery(id) === "sent") return null;
      return { id, jobId: job.id, to: this.owner, kind: "cancel-update", body: this.canceledBody(job) };
    }
    if (job.declined) return null;
    const checkout = this.latestFact(job.id, "checkout");
    const checkin = this.latestFact(job.id, "checkin");
    if (!checkout) {
      if (this.groupChat) return null;
      const id = this.hostCheckoutId(job);
      if (this.delivery(id) === "sent") return null;
      const when = this.clock(job.checkoutDate, this.defaultCheckout);
      return {
        id,
        jobId: job.id,
        to: this.owner,
        kind: "host-checkout",
        body: this.newBookingAsk(job.id) ?? `Is checkout at ${this.options.property.address} on ${when.day} still ${when.time}? Reply YES or send the new time.`,
      };
    }
    if (job.nextCheckInDate && !checkin) {
      if (this.groupChat) return null;
      const id = this.hostCheckInId(job);
      if (this.delivery(id) === "sent") return null;
      const when = this.clock(job.nextCheckInDate, this.defaultCheckIn);
      return {
        id,
        jobId: job.id,
        to: this.owner,
        kind: "host-checkin",
        body: `Is check-in at ${this.options.property.address} on ${when.day} still ${when.time}? Reply YES or send the new time.`,
      };
    }
    if (!job.announced) {
      if (this.deferCleaner) return null;
      if (!this.offerDue(job)) return null;
      const checkMinutes = checkin?.minutes ?? null;
      const checkoutWhen = this.clock(job.checkoutDate, checkout.minutes);
      const nextWhen = job.nextCheckInDate ? this.clock(job.nextCheckInDate, checkMinutes ?? this.defaultCheckIn) : null;
      const addressed = addressCleaner(this.cleanerRecord(), {
        kind: "offer",
        body: offerBody(this.options.property.address, checkoutWhen, nextWhen, job.sameDay),
      });
      if (!addressed) {
        if (!this.owner) return null;
        const holdId = `hold:${job.id}:${job.checkoutDate}`;
        if (this.delivery(holdId) === "sent") return null;
        return {
          id: holdId,
          jobId: job.id,
          to: this.owner,
          kind: "held",
          body: waitingForYesNote(this.options.property.address),
        };
      }
      const id = `offer:${job.id}:${job.checkoutDate}:${checkout.minutes}:${job.nextCheckInDate ?? ""}:${checkMinutes ?? ""}${returnSuffix(job)}`;
      if (this.delivery(id) === "sent") return null;
      return {
        id,
        jobId: job.id,
        to: addressed.to,
        kind: "offer",
        body: addressed.body,
        afterSend: () => {
          job.announced = this.currentAnnouncement(job);
        },
      };
    }
    if (this.checkoutDrift(job)) {
      if (this.updateHeld(job)) return null;
      const to = this.cleanerRecord()?.phone;
      if (!to) return null;
      const when = this.clock(job.checkoutDate, checkout.minutes);
      const id = `corrected:${job.id}:${job.checkoutDate}:${checkout.minutes}:${job.nextCheckInDate ?? ""}`;
      if (this.delivery(id) === "sent") return null;
      return {
        id,
        jobId: job.id,
        to,
        kind: "corrected",
        body: `Update: checkout at ${this.options.property.address} moved to ${when.day} at ${when.time}. Reply YES to keep the cleaning, or STOP to opt out.`,
        afterSend: () => {
          job.announced = this.currentAnnouncement(job);
        },
      };
    }
    if (this.moveDrift(job)) {
      const to = this.cleanerRecord()?.phone;
      if (!to) return null;
      const start = this.cleaningStart(job, checkout);
      const id = `moved:${job.id}:${job.moveRound ?? 0}:${start.date}:${start.minutes}`;
      if (this.delivery(id) === "sent") return null;
      return {
        id,
        jobId: job.id,
        to,
        kind: "corrected",
        body: movedCleaningBody(this.options.property.address, this.clock(start.date, start.minutes), Boolean(job.movedAfterCode)),
        afterSend: () => {
          job.announced = this.currentAnnouncement(job);
        },
      };
    }
    if (job.announced && this.stale(job)) job.announced = this.currentAnnouncement(job);
    return null;
  }

  /** Offer, reminder, and door-code texts are re-addressed here. No cleaner record means they are not sent. */
  private async emit(draft: Draft): Promise<CleanerText | null> {
    // A group that couldn't be confirmed sends one-to-one instead, with no host copy and no second group try.
    let fellBack = false;
    if (!draft.channel && this.routesToGroup(draft)) {
      let routed = draft;
      if (draft.kind === "offer" || draft.kind === "reminder") {
        const addressed = addressCleaner(this.cleanerRecord(), { kind: draft.kind, body: draft.body });
        if (!addressed) return null;
        routed = { ...draft, to: addressed.to, body: addressed.body };
      } else if (draft.kind === "cancel-update" && this.cleanerPhone) {
        routed = { ...draft, to: this.cleanerPhone };
      }
      const grouped = await this.emitRouted(routed);
      if (grouped !== undefined) return grouped;
      fellBack = true;
    }
    if ((draft.kind === "offer" || draft.kind === "reminder" || draft.kind === "pin") && !draft.channel) {
      const addressed = addressCleaner(this.cleanerRecord(), { kind: draft.kind, body: draft.body });
      if (!addressed) return null;
      const text = await this.emitOne({
        id: draft.id,
        ...(draft.jobId ? { jobId: draft.jobId } : {}),
        to: addressed.to,
        body: addressed.body,
        kind: draft.kind,
        ...(draft.afterSend ? { afterSend: draft.afterSend } : {}),
      });
      if (this.delivery(draft.id) !== "sent") return null;
      // The note said the group didn't get it. The cleaner did, so it says that instead.
      if (fellBack && draft.kind !== "pin") this.setHostNote(`group-unconfirmed:${this.options.property.id}:${draft.kind}`, groupFellBackLine(draft.kind));
      if (draft.kind === "offer" && !fellBack) await this.copyOffer({ ...draft, body: addressed.body }, addressed.to);
      return text;
    }
    if (draft.kind === "cancel-update") {
      const cleaner = this.cleanerRecord();
      if (!cleaner) return this.emitOne(draft);
      return this.emitOne({
        id: draft.id,
        ...(draft.jobId ? { jobId: draft.jobId } : {}),
        to: cleaner.phone,
        body: draft.body,
        kind: draft.kind,
      });
    }
    if (draft.channel || !JOB_TEXTS.has(draft.kind)) return this.emitOne(draft);
    const cleaner = this.cleanerRecord();
    if (!cleaner) return null;
    return this.emitOne({
      id: draft.id,
      ...(draft.jobId ? { jobId: draft.jobId } : {}),
      to: cleaner.phone,
      body: draft.body,
      kind: draft.kind,
      ...(draft.afterSend ? { afterSend: draft.afterSend } : {}),
    });
  }

  private seatHost(): void {
    if (!this.groupChat || !this.owner) return;
    if (this.ownerOptedOut || this.optedOut) {
      this.hostGroup = "out";
      return;
    }
    if (this.hostGroup === "out" || this.hostGroup === "in") return;
    if (this.hostGroupSaved) return;
    if (this.everConsented) this.hostGroup = "in";
  }

  /** The group exists for job texts once the cleaner and one more person are in it. */
  private groupRouted(): boolean {
    if (!this.groupChat || !this.cleanerPhone) return false;
    const audience = this.groupAudience();
    return audience.length >= 2 && audience.includes(this.cleanerPhone);
  }

  /**
   * Where the door code goes now. The group when it holds only the landlord and the approved cleaner,
   * or when it holds anyone else and the landlord chose the group. Otherwise the cleaner alone.
   */
  private pinChannel(): "group" | "private" {
    if (!this.groupChat || !this.groupRouted() || !this.cleanerPhone || !this.options.cleaner.approved || this.cleanerConsent !== "in") return "private";
    const audience = this.groupAudience();
    const onlyLandlordAndCleaner = Boolean(this.owner) && audience.length === 2 && audience.includes(this.owner!) && audience.includes(this.cleanerPhone);
    if (onlyLandlordAndCleaner) return "group";
    return this.groupChat.doorCodeTo === "group" ? "group" : "private";
  }

  private routesToGroup(draft: Draft): boolean {
    if (!GROUP_ROUTED.has(draft.kind) || !this.groupRouted()) return false;
    if (this.owner && draft.to === this.owner) {
      // The cancellation is for the cleaner, so it goes to the group whoever it is addressed to.
      if (draft.kind === "cancel-update") return true;
      // The landlord's own line only goes there when the landlord is in the group.
      return (draft.kind === "done" || draft.kind === "emergency") && this.groupAudience().includes(this.owner);
    }
    return true;
  }

  private seatName(phone: string): string | undefined {
    return this.groupSeats().find((seat) => seat.phone === phone)?.name;
  }

  /** The same line already posted to the group for this job, under another id. */
  private groupDuplicate(draft: Draft, id: string, body: string): boolean {
    if (draft.kind !== "done" || !draft.jobId) return false;
    const seen = this.redact(body);
    return this.outboxState.some(
      (item) => item.id !== id && item.id.endsWith(":group") && item.status === "sent" && item.kind === draft.kind && item.jobId === draft.jobId && item.body === seen,
    );
  }

  /**
   * Posts a job text once into the group, asking the cleaner by name, with no one-to-one copy.
   * Undefined when the group couldn't be confirmed, so the one-to-one text goes instead.
   * A failed or uncertain post goes to review and is never sent one-to-one as well.
   */
  private async emitRouted(draft: Draft): Promise<CleanerText | null | undefined> {
    if (!this.groupChat) return undefined;
    const id = `${draft.id}:group`;
    // A text already sent one-to-one (an older store, an earlier fallback) is never posted again.
    if (this.delivery(draft.id) === "sent" || this.delivery(id) === "sent") return null;
    const intro = INTRO_RIDES.has(draft.kind) ? this.dueIntro() : undefined;
    if (!intro) await this.ensureIntro();
    const audience = this.groupAudience();
    const name = this.seatName(draft.to);
    // The landlord's approved words are posted exactly as approved.
    const own = draft.kind === "offer" ? groupOfferBody(this.groupChat.cleanerName, draft.body) : name && draft.kind !== "host-message" ? namedAsk(name, draft.body) : draft.body;
    // Only the intro says how to leave the group. Later texts drop the STOP ask, and STOP still works.
    const body = draft.kind === "host-message" ? own : withoutStopAsk(own);
    if (this.groupDuplicate(draft, id, body)) return null;
    // A group text with the code in split digits is held, not sent, and not sent one-to-one either.
    if (draft.kind !== "pin" && this.holdsAnyCode(joinSplitDigits(body))) {
      await this.openReview("possible-code-exposure", id, true);
      return null;
    }
    const text = await this.emitOne({
      id,
      ...(draft.jobId ? { jobId: draft.jobId } : {}),
      to: this.cleanerPhone ?? audience[0] ?? draft.to,
      body: intro ? `${intro.body}\n\n${body}` : body,
      kind: draft.kind,
      channel: "group",
      audience,
      ...(draft.afterSend ? { afterSend: draft.afterSend } : {}),
    });
    const status = this.delivery(id);
    if (intro) this.noteIntro(intro, status);
    if (status === "sent") {
      if (draft.kind === "offer" && this.messagingMode() !== "cleaner-only") await this.copyOffer(draft, draft.to);
      // The landlord's own line still reaches Grok through get_state, beside the group post.
      if (this.owner && draft.to === this.owner) this.keepHostNote(`host:${draft.kind}:${draft.body}`, draft.body);
      return text;
    }
    // A failed or uncertain post goes to review. Only a group that was never confirmed falls back.
    return status === undefined && !this.options.holdSends?.() ? undefined : null;
  }

  private async copyOffer(draft: Draft, actor: string): Promise<void> {
    const mode = this.messagingMode();
    if (mode === "cleaner-only") {
      if (this.groupChat && this.owner && this.hostGroup === "in" && this.owner !== actor) {
        await this.emitGroup(`${draft.id}:host`, offerForOthers(draft.body), "offer", draft.jobId);
      }
      return;
    }
    const channel = mode === "native" ? "group" : "mirror";
    const body = offerForOthers(draft.body);
    for (const person of this.audience()) {
      if (person.phone === actor || person.consent !== "in" || this.groupPhones.includes(person.phone)) continue;
      await this.emitOne({
        id: `${draft.id}:${channel}:${person.phone}`,
        ...(draft.jobId ? { jobId: draft.jobId } : {}),
        to: person.phone,
        kind: "offer",
        channel,
        body: withChannelPrefix(body, channel),
      });
    }
  }

  private hostDirect(draft: Draft): Draft {
    if (!HOST_DIRECT.has(draft.kind)) return draft;
    return {
      id: draft.id,
      ...(draft.jobId ? { jobId: draft.jobId } : {}),
      to: this.owner ?? draft.to,
      body: draft.body,
      kind: draft.kind,
      ...(draft.afterSend ? { afterSend: draft.afterSend } : {}),
    };
  }

  private noteUnsentHost(draft: Draft): CleanerText | null {
    if (draft.channel === "group" || !draft.body) return null;
    if (draft.kind === "pin" || draft.kind === "pin-notice" || draft.kind === "pin-failed") return null;
    if (this.holdsAnyCode(draft.body)) return null;
    const forHost = (this.owner && draft.to === this.owner) || (!this.owner && HOST_DIRECT.has(draft.kind));
    if (!forHost) return null;
    if (this.outboxState.find((item) => item.id === draft.id)?.status !== "sent") this.upsert(draft, "unsent");
    this.keepHostNote(`host:${draft.kind}:${draft.body}`, draft.body);
    return { to: draft.to, body: draft.body, kind: draft.kind };
  }

  keepHostNote(id: string, body: string): void {
    if (!id || !body || this.hostNoteState.some((note) => note.id === id)) return;
    if (this.holdsAnyCode(body)) return;
    this.hostNoteState.push({ id, body });
    this.save();
  }

  /** Rewrites a kept note in place. Nothing is added when it was never kept. */
  private setHostNote(id: string, body: string): void {
    const note = this.hostNoteState.find((each) => each.id === id);
    if (!note || note.body === body || this.holdsAnyCode(body)) return;
    note.body = body;
    this.save();
  }

  hostNotes(): string[] {
    return this.hostNoteState.map((note) => note.body);
  }

  newBookingAsk(jobId: string): string | undefined {
    const name = this.options.usualTimesName;
    const job = this.jobsState.find((item) => item.id === jobId);
    if (!name || !job?.checkInDate) return undefined;
    const zone = this.options.property.timeZone;
    const day = (ymd: string) => formatWhen(zonedInstant(ymd, "12:00", zone), zone).day;
    return usualTimesAsk(name, day(job.checkInDate), day(job.checkoutDate), formatClockTime(hm(this.defaultCheckout)), formatClockTime(hm(this.defaultCheckIn)));
  }

  hostNoteEntries(): { id: string; body: string }[] {
    return this.hostNoteState.map((note) => ({ id: note.id, body: note.body }));
  }

  notePrivateCodeDelivered(): void {
    if (!this.groupChat || !this.owner) return;
    const job = this.codeJob();
    const key = job ? this.pinKey(job) : undefined;
    if (!key || this.delivery(key) !== "sent") return;
    // A code posted to the group was not delivered privately.
    if (this.outboxState.find((item) => item.id === key)?.group) return;
    this.keepHostNote(`pin-private:${key}`, privateCodeLine(this.groupChat.cleanerName));
  }

  private ownerStillGetsDone(draft: Draft): boolean {
    return draft.kind === "done" && Boolean(this.owner) && draft.to === this.owner;
  }

  private ownerDeclined(draft: Draft): boolean {
    if (!this.owner || draft.to !== this.owner || SAFETY.has(draft.kind) || this.ownerStillGetsDone(draft)) return false;
    if (this.groupChat && this.hostGroup === "out") return true;
    return this.ownerOptedOut;
  }

  private async emitOne(draft: Draft): Promise<CleanerText | null> {
    draft = this.hostDirect(draft);
    if (this.options.holdSends?.()) return null;
    if ((draft.kind === "offer" || draft.kind === "reminder" || draft.kind === "pin") && !draft.channel) {
      const addressed = addressCleaner(this.cleanerRecord(), { kind: draft.kind, body: draft.body });
      if (!addressed || draft.to !== addressed.to) return null;
    }
    if (!this.owner && HOST_DIRECT.has(draft.kind)) return this.noteUnsentHost(draft);
    if (!this.numberAllowed(draft.to)) {
      if (this.options.allowlist) return null;
      throw new Error("Cleaner Core only texts Scratch test numbers.");
    }
    // The host's own words (an approved message, the checklist, or the note on an offer) may say
    // "ready" or "door code". They never mark a job ready, and Cleaner Core's own words are still checked.
    const ownWords = this.ownWords(draft);
    if (/\bready\b/i.test(ownWords)) throw new Error("A calendar time cannot mark the job ready.");
    if (this.groupChat && draft.channel === "group") {
      const allowed = new Set(this.groupAudience());
      const audience = draft.audience ?? [];
      if (audience.length === 0 || audience.some((phone) => !allowed.has(phone))) return null;
    }
    if (this.ownerDeclined(draft)) return this.noteUnsentHost(draft);
    if (this.groupChat && draft.to === this.cleanerPhone && this.cleanerConsent === "out" && !SAFETY.has(draft.kind)) return null;
    if (draft.kind === "pin") {
      if (draft.channel === "group") {
        // The group is checked on every send, against who is in it right now.
        const now = this.groupAudience();
        const audience = draft.audience ?? [];
        const same = audience.length === now.length && audience.every((phone) => now.includes(phone));
        if (this.pinChannel() !== "group" || !same || !this.cleanerPhone || !audience.includes(this.cleanerPhone) || draft.to !== this.cleanerPhone) {
          throw new Error("The door code only goes to the approved cleaner.");
        }
      } else if (this.participantRole(draft.to) === "observer" || this.groupPhones.includes(draft.to)) {
        throw new Error("The door code only goes to the approved cleaner.");
      }
      if (!this.pin || !this.options.cleaner.approved || draft.to !== this.cleanerPhone) {
        throw new Error("The door code only goes to the approved cleaner.");
      }
    } else if (this.holdsAnyCode(draft.body)) {
      throw new Error("The door code leaked into a schedule text.");
    } else if (draft.channel === "group" && this.holdsAnyCode(joinSplitDigits(draft.body))) {
      // A group text that holds the code in split digits is held back, not sent, and goes to review.
      return this.openReview("possible-code-exposure", draft.id, true);
    } else if (draft.kind === "host-message" && this.holdsAnyCode(joinSplitDigits(draft.body))) {
      throw new Error("The door code leaked into a host message.");
    } else if (!this.pin && /\bdoor code\b/i.test(ownWords) && draft.kind !== "opt-in" && draft.kind !== "review") {
      throw new Error("Step C does not send a door code.");
    }
    if (this.optedOut && !SAFETY.has(draft.kind) && !this.ownerStillGetsDone(draft)) return draft.to === this.owner ? this.noteUnsentHost(draft) : null;
    if (this.participantConsent.get(draft.to) === "out" && !SAFETY.has(draft.kind) && !this.ownerStillGetsDone(draft)) {
      return draft.to === this.owner ? this.noteUnsentHost(draft) : null;
    }
    const existing = this.outboxState.find((item) => item.id === draft.id);
    if (existing?.status === "sent" || existing?.status === "canceled") return null;
    if (existing?.lease?.state === "revoked" || existing?.lease?.state === "expired") return null;
    if (existing?.status === "uncertain") return this.openReview("uncertain-sms", draft.id, true);
    const text: CleanerText = {
      to: draft.to,
      body: draft.body,
      kind: draft.kind,
      ...(draft.channel ? { channel: draft.channel } : {}),
      ...(draft.audience ? { audience: [...draft.audience] } : {}),
    };
    this.upsert(draft, "uncertain");
    this.save();
    try {
      await this.options.sink.send(text);
    } catch (err) {
      if (err instanceof HaltError) throw err;
      if (err instanceof GroupNotConfirmed && draft.channel === "group") {
        this.dropUncertain(draft.id);
        this.save();
        // Said once per number and code, whatever was being sent: the group can't start until it changes.
        if (err.refused) {
          const { phone, code } = err.refused;
          this.keepHostNote(`group-refused:${this.options.property.id}:${phone}:${code ?? ""}`, groupRefusedLine({ phone, ...(code !== undefined ? { code } : {}) }));
        }
        if (draft.kind !== "pin" && draft.kind !== "intro" && !isPrivateCodeLine(draft.body)) {
          this.keepHostNote(`group-unconfirmed:${this.options.property.id}:${draft.kind}`, groupUnconfirmedLine(draft.kind));
        }
        return null;
      }
      this.upsert(draft, "failed");
      this.counters.failed += 1;
      await this.openReview("failed-sms", draft.id, false);
      this.logSend(draft.kind, "failed", draft.to);
      this.save();
      return null;
    }
    if (this.halt === "after-accept" && draft.kind === "offer") {
      this.counters.uncertain += 1;
      this.logSend(draft.kind, "uncertain", draft.to);
      throw new HaltError("after-accept");
    }
    this.upsert(draft, "sent");
    if (draft.kind === "pin") this.pinPhase.set(draft.id, "accepted");
    this.counters.sent += 1;
    if (draft.kind === "stop") this.counters.stop += 1;
    if (draft.kind === "emergency") this.counters.injury += 1;
    this.transcriptState.push(this.redact(draft.body));
    draft.afterSend?.();
    this.logOutbound(draft);
    this.logSend(draft.kind, "sent", draft.to);
    this.save();
    return text;
  }

  /** The part of a text Cleaner Core wrote itself. The host's own words are left out. */
  private ownWords(draft: Draft): string {
    if (draft.kind === "host-message" || draft.kind === "checklist") return "";
    if (draft.kind !== "offer") return draft.body;
    const note = hostNoteOf(draft.body);
    return draft.body.slice(0, draft.body.length - note.length);
  }

  private upsert(draft: Draft, status: "sent" | "failed" | "uncertain" | "canceled" | "unsent"): void {
    const next: OutboxItem = {
      id: draft.id,
      to: draft.to,
      body: this.redact(draft.body),
      kind: draft.kind,
      status,
      ...(draft.jobId ? { jobId: draft.jobId } : {}),
      ...(draft.channel === "group" ? { group: true as const } : {}),
      lease: {
        version: 1,
        actor: "engine",
        source: draft.kind,
        reason: status,
        at: this.now().toISOString(),
        state: status === "sent" ? "committed" : status === "uncertain" ? "uncertain" : status === "canceled" ? "revoked" : "open",
      },
    };
    const index = this.outboxState.findIndex((item) => item.id === draft.id);
    if (index >= 0) this.outboxState[index] = next;
    else this.outboxState.push(next);
  }

  private async safety(id: string, run: () => Promise<ReceiveResult & { seen?: boolean }>): Promise<ReceiveResult> {
    const result = await run();
    if (result.seen) this.inboundIds.push(id);
    const { seen: _seen, ...publicResult } = result;
    this.save();
    return publicResult;
  }

  private async emergency(from: string, inboundId: string): Promise<ReceiveResult & { seen?: boolean }> {
    this.problemHold = true;
    if (!this.holdCause) this.holdCause = "injury";
    const job = this.conversationJob() ?? this.ordered()[0];
    const key = `${from}|${job?.id ?? "none"}|${job?.version ?? 0}`;
    if (this.injurySent.includes(key)) return { handled: true, reason: "emergency", sent: [], seen: true };
    return this.alertHostOfInjury(from, inboundId, key, job?.id);
  }

  private injuryAlert(from: string): string {
    const address = this.options.property.address;
    const role = this.participantRole(from);
    if (from === this.cleanerPhone || role === "cleaner") {
      return `The cleaner at ${address} says someone is hurt. They've been told to call 911.`;
    }
    if (role === "observer") return `An observer at ${address} says someone is hurt. They've been told to call 911.`;
    if (role === "manager") return `A manager at ${address} says someone is hurt. They've been told to call 911.`;
    return `Someone at ${address} says someone is hurt. They've been told to call 911.`;
  }

  private async alertHostOfInjury(from: string, inboundId: string, key: string, jobId?: string): Promise<ReceiveResult & { seen?: boolean }> {
    const reporterIsHost = Boolean(this.owner && from === this.owner);
    const hostId = `emergency-host:${key}`;
    const host = !reporterIsHost && this.owner
      ? await this.emit({
          id: hostId,
          ...(jobId ? { jobId } : {}),
          to: this.owner,
          kind: "emergency",
          body: this.injuryAlert(from),
        })
      : null;
    // The hold line tells the landlord to restart the job through Grok, so it stays one-to-one.
    const hold = !reporterIsHost && this.owner
      ? await this.emitOne({
          id: `injury-hold:${key}`,
          ...(jobId ? { jobId } : {}),
          to: this.owner,
          kind: "emergency",
          body: injuryHoldLine(this.options.property.address, this.helper()),
        })
      : null;
    const hostReached = !reporterIsHost && this.delivery(hostId) === "sent";
    const ack = await this.emit({
      id: `emergency:${inboundId}`,
      ...(jobId ? { jobId } : {}),
      to: from,
      kind: "emergency",
      body: reporterIsHost ? HOST_INJURY : hostReached ? CLEANER_HURT : CLEANER_HURT_MISSED,
    });
    if (ack) this.injurySent.push(key);
    return { handled: true, reason: "emergency", sent: [...(host ? [host] : []), ...(hold ? [hold] : []), ...(ack ? [ack] : [])], seen: Boolean(ack) };
  }

  private async stopMember(from: string, inboundId: string): Promise<ReceiveResult & { seen?: boolean }> {
    const ack = this.options.stopReply ?? smsStopAck();
    if (from === this.owner && (this.ownerOptedOut || this.hostGroup === "out")) {
      return { handled: true, reason: "stop", sent: [], seen: true };
    }
    if (from === this.cleanerPhone && this.cleanerConsent === "out") {
      return { handled: true, reason: "stop", sent: [], seen: true };
    }
    if (from !== this.owner && from !== this.cleanerPhone && this.participantConsent.get(from) === "out") {
      return { handled: true, reason: "stop", sent: [], seen: true };
    }
    if (from === this.owner) this.markOwnerStopped();
    if (from === this.cleanerPhone) {
      this.cleanerConsent = "out";
      this.problemHold = true;
      this.holdCause = "cleaner";
    }
    this.participantConsent.set(from, "out");
    if (from !== this.owner) this.options.onConsent?.(from, "out");
    const replyBody = from === this.owner ? hostStopReply(this.options.property.address, this.problemHold) : ack;
    const result = await this.reply(from, replyBody, "stop", "stop", inboundId);
    const note: CleanerText[] = [];
    if (from === this.cleanerPhone && this.owner && from !== this.owner) {
      const held = await this.emit({
        id: `stop-host:${inboundId}`,
        to: this.owner,
        kind: "held",
        body: cleanerOptOutHold(this.options.property.address, this.helper()),
      });
      if (held) note.push(held);
    }
    return { handled: true, reason: "stop", sent: [...result.sent, ...note], seen: this.replySeen("stop", inboundId, result.sent.length) };
  }

  private groupSeats(): GroupSeat[] {
    const seats: GroupSeat[] = [];
    if (this.owner && this.groupChat) {
      seats.push({
        phone: this.owner,
        name: this.groupChat.hostName,
        role: "host",
        approved: true,
        consent: this.hostGroup,
      });
    }
    if (this.cleanerPhone && this.groupChat) {
      seats.push({
        phone: this.cleanerPhone,
        name: this.groupChat.cleanerName,
        role: "cleaner",
        approved: this.options.cleaner.approved,
        consent: this.cleanerConsent,
      });
    }
    for (const extra of this.groupChat?.extra ?? []) {
      const phone = parsePhone(extra.phone);
      if (!phone) continue;
      seats.push({
        phone,
        name: extra.name,
        role: "other",
        approved: false,
        consent: this.participantConsent.get(phone) ?? "pending",
      });
    }
    return seats;
  }

  private groupAudience(): string[] {
    return this.groupSeats().filter((seat) => seat.consent === "in").map((seat) => seat.phone);
  }

  /** The intro for the people in the group now. None until the cleaner and one more person are in. */
  private introId(): { id: string; members: string; seats: GroupSeat[] } | undefined {
    if (!this.groupChat) return undefined;
    const seats = this.groupSeats().filter((seat) => seat.consent === "in");
    // The group starts once the cleaner has joined the host or a contact. Contacts alone don't start it.
    if (seats.length < 2 || !seats.some((seat) => seat.phone === this.cleanerPhone)) return undefined;
    const members = seats.map((seat) => seat.phone).sort().join(",");
    // A membership introduced before (a member left, then came back) gets a new id, so its intro is posted again.
    const base = `intro:${members}`;
    let id = base;
    for (let n = 2; this.delivery(id) !== undefined; n += 1) id = `${base}:${n}`;
    return { id, members, seats };
  }

  /**
   * Posts an intro whenever the people in the group differ from the last group that got one, as soon as
   * two people in the group have said yes. Only engine steps call it. Opening the engine never does.
   * A failed or uncertain intro goes to review and is not posted again for that membership, and it never
   * holds back the group's other texts.
   */
  private async ensureIntro(): Promise<CleanerText | null> {
    const intro = this.dueIntro();
    if (!intro) return null;
    const text = await this.emit({ id: intro.id, to: intro.to, body: intro.body, kind: "intro", channel: "group", audience: intro.audience });
    // Once an attempt is on record (sent, failed or waiting), this membership is introduced.
    if (this.delivery(intro.id) !== undefined) this.lastIntro = intro.members;
    if (text) this.pendingIntros.push(text);
    return text;
  }

  /** The intro the group is owed now, if any. */
  private dueIntro(): { id: string; members: string; to: string; audience: string[]; body: string } | undefined {
    const intro = this.introId();
    if (!intro || !this.groupChat || this.lastIntro === intro.members) return undefined;
    const audience = intro.seats.map((seat) => seat.phone);
    const to = audience.find((phone) => phone === this.cleanerPhone) ?? audience[0];
    if (!to) return undefined;
    const body = groupIntroBody(intro.seats.map((seat) => seat.name), this.groupChat.hostName, this.options.property.address);
    return { id: intro.id, members: intro.members, to, audience, body };
  }

  /** Records an intro that went out inside a job text, with that post's outcome. */
  private noteIntro(intro: NonNullable<ReturnType<Engine["dueIntro"]>>, status: OutboxItem["status"] | undefined): void {
    if (status === undefined) return;
    this.upsert({ id: intro.id, to: intro.to, body: intro.body, kind: "intro", channel: "group", audience: intro.audience }, status);
    this.lastIntro = intro.members;
  }

  /** An intro posted during a step is listed first among that step's texts. */
  private takeIntros(): CleanerText[] {
    const taken = this.pendingIntros;
    this.pendingIntros = [];
    return taken;
  }

  private async emitGroup(id: string, body: string, kind: TextKind, jobId?: string): Promise<CleanerText | null> {
    if (kind !== "intro") await this.ensureIntro();
    const audience = this.groupAudience();
    const to = audience.find((phone) => phone === this.cleanerPhone) ?? audience[0];
    if (!to) return null;
    return this.emit({
      id,
      ...(jobId ? { jobId } : {}),
      to,
      body,
      kind,
      channel: "group",
      audience,
    });
  }

  private async stop(from: string, inboundId: string): Promise<ReceiveResult & { seen?: boolean }> {
    if (this.groupChat) return this.stopMember(from, inboundId);
    const ack = this.options.stopReply ?? smsStopAck();
    if (this.isExtraParticipant(from)) {
      if (this.participantConsent.get(from) === "out") return { handled: true, reason: "stop", sent: [], seen: true };
      this.participantConsent.set(from, "out");
      this.options.onConsent?.(from, "out");
      const result = await this.reply(from, ack, "stop", "stop", inboundId);
      return { ...result, seen: this.replySeen("stop", inboundId, result.sent.length) };
    }
    if (from === this.cleanerPhone && this.cleanerConsent === "out") {
      return { handled: true, reason: "stop", sent: [], seen: true };
    }
    if (from === this.owner && this.ownerOptedOut) {
      return { handled: true, reason: "stop", sent: [], seen: true };
    }
    if (this.pin && from === this.cleanerPhone) {
      this.cleanerConsent = "out";
      this.problemHold = true;
      this.holdCause = "cleaner";
      this.options.onConsent?.(from, "out");
      const result = await this.reply(from, ack, "stop", "stop", inboundId);
      const note = await this.hostStopNote(from, inboundId);
      return { handled: true, reason: "stop", sent: [...result.sent, ...note], seen: this.replySeen("stop", inboundId, result.sent.length) };
    }
    if (from === this.owner) {
      this.markOwnerStopped();
      const result = await this.reply(from, hostStopReply(this.options.property.address, this.problemHold), "stop", "stop", inboundId);
      return { ...result, seen: this.replySeen("stop", inboundId, result.sent.length) };
    }
    this.optedOut = true;
    this.cancelPendingReminders();
    const result = await this.reply(from, ack, "stop", "stop", inboundId);
    return { ...result, seen: this.replySeen("stop", inboundId, result.sent.length) };
  }

  private replySeen(kind: string, inboundId: string, sentNow: number): boolean {
    return sentNow > 0 || this.delivery(`${kind}:${inboundId}`) === "sent";
  }

  /** What the host's STOP changes here: in a group they leave it, and one-to-one they get nothing but safety texts. */
  private markOwnerStopped(): void {
    if (this.groupChat) {
      this.hostGroup = "out";
      this.ownerOptedOut = true;
      this.problemHold = true;
      if (this.owner) this.participantConsent.set(this.owner, "out");
    } else {
      this.ownerOptedOut = true;
      if (this.pin) this.problemHold = true;
      else this.optedOut = true;
    }
    this.rememberOwnerHold();
  }

  private ownerStillOut(): boolean {
    return this.ownerOptedOut || (Boolean(this.groupChat) && this.hostGroup === "out") || (!this.pin && this.optedOut);
  }

  /** What the host's START changes here. A hold stays until the host clears it. */
  private markOwnerStarted(): void {
    this.ownerOptedOut = false;
    if (!this.pin) this.optedOut = false;
    if (this.groupChat && this.hostGroup === "out") this.hostGroup = "in";
  }

  ownerKeyword(keyword: "stop" | "start"): void {
    if (!this.owner) return;
    if (keyword === "stop") {
      if (this.ownerOptedOut || (this.groupChat && this.hostGroup === "out")) return;
      this.markOwnerStopped();
    } else {
      if (!this.ownerStillOut()) return;
      this.markOwnerStarted();
    }
    this.save();
  }

  /** True once a contact's START got the reply that asks for their YES, which counts as their invite. */
  private askedToRejoin(phone: string): boolean {
    const body = contactStartAck(this.options.property.address);
    return this.outboxState.some((item) => item.to === phone && item.kind === "start" && item.status === "sent" && item.body === body);
  }

  /** A saved contact, not the host or the cleaner, who opted out here. */
  private isOutContact(phone: string): boolean {
    return phone !== this.owner && phone !== this.cleanerPhone && this.participantConsent.get(phone) === "out";
  }

  private rememberOwnerHold(): void {
    if (this.holdCause !== "cleaner") this.holdCause = "owner";
    this.keepHostNote(`owner-hold:${this.options.property.id}`, ownerOptOutHoldNote(this.options.property.address, this.helper()));
  }

  private async hostStopNote(from: string, inboundId: string): Promise<CleanerText[]> {
    if (!this.options.noteHostOnStop || !this.owner || from === this.owner) return [];
    const text = await this.emit({
      id: `stop-host:${inboundId}`,
      to: this.owner,
      kind: "held",
      body: cleanerOptOutHold(this.options.property.address, this.helper()),
    });
    return text ? [text] : [];
  }

  private async start(from: string, inboundId: string): Promise<ReceiveResult & { seen?: boolean }> {
    if (from === this.owner) {
      if (this.delivery(`start:${inboundId}`) === "sent") return { handled: true, reason: "start", sent: [], seen: true };
      if (!this.ownerStillOut()) return { handled: true, reason: "start", sent: [], seen: true };
      this.markOwnerStarted();
      const result = await this.reply(from, hostStartReply(this.options.property.address, this.problemHold, this.helper()), "start", "start", inboundId);
      return { ...result, seen: this.replySeen("start", inboundId, result.sent.length) };
    }
    if (this.problemHold && this.pin && from === this.cleanerPhone) {
      if (this.cleanerConsent === "out" && !this.groupChat) {
        this.cleanerConsent = "in";
        const result = await this.reply(from, START_ACK, "start", "start", inboundId);
        return { ...result, seen: this.replySeen("start", inboundId, result.sent.length) };
      }
      if (this.cleanerConsent === "in") {
        const result = await this.guide(from, inboundId);
        return { ...result, seen: this.replySeen("next", inboundId, result.sent.length) };
      }
      return { handled: true, reason: "ignored", sent: [], seen: true };
    }
    if (this.delivery(`start:${inboundId}`) === "sent") {
      if (this.pin && from === this.cleanerPhone && this.cleanerConsent === "out") this.cleanerConsent = "in";
      return { handled: true, reason: "start", sent: [], seen: true };
    }
    if (this.pin && from === this.cleanerPhone) {
      if (this.groupChat && this.cleanerConsent === "out") {
        return { handled: true, reason: "ignored", sent: [], seen: true };
      }
      if (this.cleanerConsent === "out") {
        this.cleanerConsent = "in";
        const result = await this.reply(from, START_ACK, "start", "start", inboundId);
        return { ...result, seen: this.replySeen("start", inboundId, result.sent.length) };
      }
      // A set-aside cleaning (#323) takes START only when no newer cleaning's code went out.
      const ready = this.ordered().filter((item) => this.pinDelivered(item) && !item.started && !item.done);
      const job = ready.find((item) => !this.setAside(item)) ?? ready[0];
      if (this.cleanerConsent !== "in" || !job) {
        if (this.cleanerConsent === "in") {
          const result = await this.guide(from, inboundId);
          return { ...result, seen: this.replySeen("next", inboundId, result.sent.length) };
        }
        return { handled: true, reason: "ignored", sent: [], seen: true };
      }
      const result = await this.reply(from, "Got it, cleaning started.", "started", "start", inboundId, job.id);
      if (result.sent.length > 0) {
        job.started = true;
        job.startedAt ??= this.now().toISOString();
      }
      return { ...result, seen: result.sent.length > 0 };
    }
    if (this.isOutContact(from)) {
      this.participantConsent.set(from, "pending");
      const result = await this.reply(from, contactStartAck(this.options.property.address), "start", "start", inboundId);
      return { ...result, seen: this.replySeen("start", inboundId, result.sent.length) };
    }
    if (!this.everConsented) return { handled: true, reason: "ignored", sent: [], seen: true };
    this.optedOut = false;
    const result = await this.reply(from, START_ACK, "start", "start", inboundId);
    return { ...result, seen: this.replySeen("start", inboundId, result.sent.length) };
  }

  private async reply(to: string, body: string, kind: TextKind, reason: ReceiveReason, inboundId: string, jobId?: string): Promise<ReceiveResult> {
    const text = await this.emit({ id: `${kind}:${inboundId}`, to, body, kind, ...(jobId ? { jobId } : {}) });
    return { handled: true, reason, sent: text ? [text] : [] };
  }

  private markIgnored(id: string): ReceiveResult {
    this.inboundIds.push(id);
    return { handled: true, reason: "ignored", sent: [] };
  }

  /**
   * The cleaning a YES, NO, or time answers: the first one still being timed or offered. A cleaning
   * whose checkout day passed before anyone timed or took it is skipped while a later one is open,
   * so it never swallows the cleaner's YES to the next offer.
   */
  private conversationJob(): Job | undefined {
    const open = this.ordered().filter((job) => {
      const status = this.derive(job);
      return status === "discovered" || status === "awaiting_checkin" || status === "host_confirmed" || status === "offered";
    });
    return open.find((job) => !this.beforeToday(this.cleaningDay(job))) ?? open[0];
  }

  /** The day a cleaning happens: its moved day (move_cleaning), else its checkout day. */
  private cleaningDay(job: Job): string {
    return job.cleanOn?.date ?? job.checkoutDate;
  }

  private derive(job: Job): JobStatus {
    if (job.canceled) return "canceled";
    if (job.declined) return "declined";
    // A started or finished cleaning keeps that status when a later booking changes its next check-in.
    // Moving its checkout clears both flags, so a moved job is timed and offered again.
    if (job.done) return "done";
    if (job.started) return "in_progress";
    const checkout = this.latestFact(job.id, "checkout");
    const checkin = this.latestFact(job.id, "checkin");
    if (!checkout) return "discovered";
    if (job.nextCheckInDate && !checkin) return "awaiting_checkin";
    if (!job.announced) return "host_confirmed";
    if (this.confirmSent(job) && !this.stale(job)) {
      if (this.pinDelivered(job)) return "cleared";
      // A moved cleaning the host already cleared isn't waiting on the guests: its code waits for the moved start.
      if (job.cleanOn && this.pinKey(job)) return "confirmed";
      if (this.pin && this.checkoutReached(job)) return "awaiting_departure";
      return "confirmed";
    }
    return "offered";
  }

  private view(job: Job): JobView {
    const status = this.derive(job);
    const checkout = this.latestFact(job.id, "checkout");
    const checkin = this.latestFact(job.id, "checkin");
    const live = !job.canceled && !job.declined;
    const checkoutClock = checkout ? this.clock(job.checkoutDate, checkout.minutes) : null;
    const checkinClock = checkin && job.nextCheckInDate ? this.clock(job.nextCheckInDate, checkin.minutes) : null;
    return {
      id: job.id,
      departingUid: job.departingUid,
      arrivingUid: job.arrivingUid,
      ...(job.checkInDate ? { checkInDate: job.checkInDate } : {}),
      status,
      live,
      textsBlocked: !live || this.optedOut || this.problemHold,
      checkoutDate: job.checkoutDate,
      nextCheckInDate: job.nextCheckInDate,
      sameDay: job.sameDay,
      checkoutTime: checkoutClock?.time ?? null,
      nextCheckInTime: checkinClock?.time ?? null,
      checkoutAt: checkout ? zonedInstant(job.checkoutDate, hm(checkout.minutes), this.options.property.timeZone) : null,
      nextCheckInAt: checkin && job.nextCheckInDate ? zonedInstant(job.nextCheckInDate, hm(checkin.minutes), this.options.property.timeZone) : null,
      ...(job.cleanOn
        ? {
            movedTo: {
              date: job.cleanOn.date,
              ...this.clock(job.cleanOn.date, job.cleanOn.minutes),
              at: zonedInstant(job.cleanOn.date, hm(job.cleanOn.minutes), this.options.property.timeZone),
              round: job.moveRound ?? 1,
            },
          }
        : {}),
      ...(job.movedAfterCode ? { movedAfterCode: true as const } : {}),
      ...(this.setAside(job) ? { setAside: true as const } : {}),
      version: job.version,
      hostCheckoutVersion: checkout?.version ?? 0,
      hostCheckInVersion: checkin?.version ?? 0,
      asking: status === "discovered" && this.delivery(this.hostCheckoutId(job)) === "sent" ? "checkout" : status === "awaiting_checkin" ? "checkin" : null,
      ...(job.arrivalAt ? { arrivalTime: formatWhen(job.arrivalAt, this.options.property.timeZone).time } : {}),
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      ...(job.doneAt ? { doneAt: job.doneAt } : {}),
      ...(job.photos ? { photos: job.photos } : {}),
      ...(job.photosSaved ? { photosSaved: job.photosSaved } : {}),
      ...(job.notes ? { notes: [...job.notes] } : {}),
      ...(job.checklist ? { checklist: [...job.checklist] } : {}),
      ...(job.checklistConfirmedAt ? { checklistConfirmedAt: job.checklistConfirmedAt } : {}),
      ...(job.supplyReport ? { supplyReport: { ...job.supplyReport } } : {}),
      ...(job.arrivalSupplyReport ? { arrivalSupplyReport: { ...job.arrivalSupplyReport } } : {}),
    };
  }

  /** When this job's checkout update may go: its last checkout change plus the hold. */
  private updateDue(job: Job): number | undefined {
    const settle = this.options.updateSettleMs ?? 0;
    if (settle <= 0 || !this.checkoutDrift(job)) return undefined;
    const at = Date.parse(this.latestFact(job.id, "checkout")?.at ?? "");
    return Number.isNaN(at) ? undefined : at + settle;
  }

  private updateHeld(job: Job): boolean {
    if (this.sendHeldUpdate) return false;
    const due = this.updateDue(job);
    return due !== undefined && this.now().getTime() < due;
  }

  private heldJobs(): Job[] {
    return this.ordered().filter((job) => !job.canceled && !job.declined && this.updateDue(job) !== undefined);
  }

  updateDueAt(): string | undefined {
    const due = this.heldJobs().map((job) => this.updateDue(job) ?? Infinity);
    if (due.length === 0) return undefined;
    return new Date(Math.min(...due)).toISOString();
  }

  async sendDueUpdates(): Promise<CleanerText[]> {
    if (!this.enabled || !this.everConsented || this.heldJobs().length === 0) return [];
    const sent = await this.drainOne();
    this.save();
    return sent;
  }

  private checkoutDrift(job: Job): boolean {
    const checkout = this.latestFact(job.id, "checkout");
    if (!job.announced || !checkout) return false;
    return job.announced.checkoutDate !== job.checkoutDate || job.announced.checkoutMinutes !== checkout.minutes;
  }

  /** Clears the host's times for a field. Each one with a save time is kept, with the checkout it was for. */
  private clearHostTime(jobId: string, field: "checkout" | "checkin", checkoutDate: string): void {
    const cleared = this.hostFacts.filter((fact) => fact.jobId === jobId && fact.field === field);
    const kept = cleared.filter((fact) => fact.at).map((fact) => ({ ...fact, checkoutDate }));
    if (kept.length > 0) this.clearedHostFacts = [...this.clearedHostFacts, ...kept].slice(-MAX_CLEARED_HOST_FACTS);
    this.hostFacts = this.hostFacts.filter((fact) => fact.jobId !== jobId || fact.field !== field);
  }

  private stale(job: Job): boolean {
    if (!job.announced) return false;
    const current = this.currentAnnouncement(job);
    if (!current) return false;
    return JSON.stringify(current) !== JSON.stringify(job.announced);
  }

  private currentAnnouncement(job: Job): Announced | null {
    const checkout = this.latestFact(job.id, "checkout");
    if (!checkout) return null;
    const checkin = this.latestFact(job.id, "checkin");
    return {
      checkoutDate: job.checkoutDate,
      checkoutMinutes: checkout.minutes,
      nextCheckInDate: job.nextCheckInDate,
      checkInMinutes: job.nextCheckInDate ? (checkin?.minutes ?? null) : null,
      ...(job.moveRound ? { move: job.moveRound } : {}),
    };
  }

  private confirmSent(job: Job): boolean {
    const checkout = this.latestFact(job.id, "checkout");
    if (!checkout) return false;
    return this.delivery(confirmId(job, checkout.minutes)) === "sent";
  }

  private canRemind(job: Job): boolean {
    const status = this.derive(job);
    if (this.stale(job)) return false;
    if (this.pin) return status === "confirmed" || status === "awaiting_departure";
    return status === "offered" || status === "confirmed";
  }

  /**
   * True when the offer trigger lets a job's first offer go now. A timed offer goes on the trigger
   * day, but no later than the day before checkout. With days-after-check-in, a job with no known
   * check-in is not held.
   */
  private offerDue(job: Job): boolean {
    const trigger = this.options.offerTrigger;
    if (!trigger) return true;
    // A Scratch test turnover is made on demand to test the texts now (23 Nov Grok run): its offer waits for
    // neither quiet hours nor the first-text day.
    if (job.id === TEST_TURN_ID) return true;
    if (this.inQuietHours()) return false;
    if (trigger.kind === "when-confirmed") return true;
    if (trigger.kind === "days-after-check-in" && !job.checkInDate) return true;
    const wanted = trigger.kind === "days-before-checkout" ? addCalendarDays(job.checkoutDate, -trigger.days) : addCalendarDays(job.checkInDate!, trigger.days);
    const latest = addCalendarDays(job.checkoutDate, -1);
    const day = wanted < latest ? wanted : latest;
    return this.now().getTime() >= Date.parse(zonedInstant(day, trigger.localTime, this.options.property.timeZone));
  }

  markUsualTimes(jobId: string): void {
    const job = this.jobsState.find((item) => item.id === jobId);
    if (!job) return;
    job.usualTimes = true;
    this.save();
  }

  offerDayReached(jobId: string): boolean {
    const job = this.jobsState.find((item) => item.id === jobId);
    if (!job) return false;
    const trigger = this.options.offerTrigger;
    const timed = trigger && trigger.kind !== "when-confirmed" && !(trigger.kind === "days-after-check-in" && !job.checkInDate) ? trigger : undefined;
    const latest = addCalendarDays(job.checkoutDate, -1);
    const wanted = !timed ? latest : timed.kind === "days-before-checkout" ? addCalendarDays(job.checkoutDate, -timed.days) : addCalendarDays(job.checkInDate!, timed.days);
    const day = wanted < latest ? wanted : latest;
    return this.now().getTime() >= Date.parse(zonedInstant(day, timed?.localTime ?? "09:00", this.options.property.timeZone));
  }

  private triggerDue(trigger: ReminderTrigger, checkoutDate: string): boolean {
    const day = trigger.kind === "days-before-checkout" ? addCalendarDays(checkoutDate, -(trigger.days ?? 0)) : checkoutDate;
    return this.now().getTime() >= Date.parse(zonedInstant(day, trigger.localTime, this.options.property.timeZone));
  }

  private latestFact(jobId: string, field: "checkout" | "checkin"): HostFact | undefined {
    return this.hostFacts.filter((fact) => fact.jobId === jobId && fact.field === field).sort((a, b) => a.version - b.version).at(-1);
  }

  private addFact(jobId: string, field: "checkout" | "checkin", minutes: number): void {
    const latest = this.latestFact(jobId, field);
    if (latest?.minutes === minutes) return;
    this.hostFacts.push({ jobId, field, version: (latest?.version ?? 0) + 1, minutes, at: this.now().toISOString() });
    this.cancelPendingReminders(jobId);
    // A new checkout or check-in time can leave a moved cleaning outside its gap: then the move is dropped.
    const job = this.jobsState.find((item) => item.id === jobId);
    if (job?.cleanOn && this.moveRefusal(job, job.cleanOn.date, job.cleanOn.minutes, false)) {
      const when = this.clock(job.cleanOn.date, job.cleanOn.minutes);
      this.dropMove(job);
      this.keepHostNote(`host:move-dropped:${job.id}:${job.moveRound}`, `The cleaning moved to ${when.day} at ${when.time} no longer fits between checkout and the next check-in, so it's back at checkout. The cleaner is asked again.`);
    }
  }

  private toldOwner(jobId: string): boolean {
    return this.outboxState.some((item) => item.jobId === jobId && item.status === "sent" && item.kind !== "cancel-update");
  }

  /** A text posted into the group is kept under `{id}:group`, and counts as the delivery of `id`. */
  private delivery(id: string): OutboxItem["status"] | undefined {
    const status = (key: string) => this.outboxState.find((item) => item.id === key)?.status;
    return status(id) ?? status(`${id}:group`);
  }

  private dropUncertain(id: string): void {
    const index = this.outboxState.findIndex((item) => item.id === id && item.status === "uncertain");
    if (index >= 0) this.outboxState.splice(index, 1);
  }

  private cancelPendingReminders(jobId?: string): void {
    for (const item of this.outboxState) {
      if (item.kind !== "reminder" || item.status === "sent") continue;
      if (jobId && item.jobId !== jobId) continue;
      item.status = "canceled";
    }
  }

  private cancelOtherReminders(jobId: string, triggerId: string, keepId: string): void {
    for (const item of this.outboxState) {
      if (item.kind !== "reminder" || item.jobId !== jobId || item.status === "sent" || item.id === keepId || item.id === `${keepId}:group`) continue;
      if (item.id.startsWith(`reminder:${jobId}:${triggerId}:`)) item.status = "canceled";
    }
  }

  private ordered(): Job[] {
    return [...this.jobsState].sort((a, b) => a.checkoutDate.localeCompare(b.checkoutDate) || a.id.localeCompare(b.id));
  }

  private clock(ymd: string, minutes: number): { day: string; time: string } {
    return formatWhen(zonedInstant(ymd, hm(minutes), this.options.property.timeZone), this.options.property.timeZone);
  }

  private scratchReady(): boolean {
    if (!this.owner || !this.cleanerPhone) return false;
    if (this.options.allowlist) return this.numberAllowed(this.owner) && this.numberAllowed(this.cleanerPhone);
    return isScratchTestNumber(this.owner) && isScratchTestNumber(this.cleanerPhone);
  }

  private numberAllowed(phone: string): boolean {
    const parsed = parsePhone(phone) ?? phone;
    const allowlist = this.options.allowlist;
    if (typeof allowlist === "function") return allowlist(parsed);
    if (allowlist) return allowlist.some((item) => (parsePhone(item) ?? item) === parsed);
    return isScratchTestNumber(parsed);
  }

  /** The confirmed job the host's departure or a later checkout time is about. A started or finished cleaning is never moved or released again. */
  private releaseJob(): Job | undefined {
    const waiting = this.ordered().filter((job) => {
      if (job.done || job.started) return false;
      const status = this.derive(job);
      return status === "confirmed" || status === "awaiting_departure" || status === "cleared";
    });
    // A set-aside cleaning (#323) never takes the newer cleaning's "guests have left".
    return waiting.find((job) => !this.setAside(job)) ?? waiting[0];
  }

  /** The job whose door-code text is the latest: the one waiting for release, or else the last cleaning that started. */
  private codeJob(): Job | undefined {
    return this.releaseJob() ?? this.ordered().filter((job) => !job.canceled && !job.declined && (job.done || job.started)).at(-1);
  }

  private pinKey(job: Job): string | undefined {
    const checkout = this.latestFact(job.id, "checkout");
    if (!checkout || !this.cleared(job, checkout)) return undefined;
    return `pin:${job.id}:${job.checkoutDate}:${checkout.minutes}:${checkout.version}${job.releaseRound ? `:r${job.releaseRound}` : ""}`;
  }

  /** True when the job's latest clearance matches its current checkout. */
  private cleared(job: Job, checkout: HostFact): boolean {
    const clearance = [...this.clearances].reverse().find((item) => item.jobId === job.id);
    return Boolean(clearance && clearance.checkoutDate === job.checkoutDate && clearance.minutes === checkout.minutes && clearance.hostVersion === checkout.version);
  }

  /** The host's checkout question's outbox id. It is stored, so it must stay the same. */
  private hostCheckoutId(job: Job): string {
    return `host-checkout:${job.id}:${job.checkoutDate}:${this.defaultCheckout}`;
  }

  /** The host's check-in question's outbox id. It is stored, so it must stay the same. */
  private hostCheckInId(job: Job): string {
    return `host-checkin:${job.id}:${job.nextCheckInDate}:${this.defaultCheckIn}`;
  }

  private pinDelivered(job: Job): boolean {
    const key = this.pinKey(job);
    return Boolean(key && this.delivery(key) === "sent");
  }

  async reportPin(id: string, status: string): Promise<void> {
    const item = this.outboxState.find((row) => row.id === id && row.kind === "pin");
    if (!item) return;
    const phase = this.pinPhase.get(id) ?? (item.status === "failed" ? "failed" : item.status === "sent" ? "accepted" : undefined);
    const normalized = status.toLowerCase();
    if (normalized === "sent" || normalized === "") return;
    if (normalized === "delivered") {
      if (phase === "failed" || phase === "undelivered" || phase === "delivered") return;
      this.pinPhase.set(id, "delivered");
      this.save();
      this.notePrivateCodeDelivered();
      return;
    }
    if (normalized !== "failed" && normalized !== "undelivered") return;
    if (phase === "failed" || phase === "undelivered") return;
    const failedPhase = normalized === "undelivered" ? "undelivered" : "failed";
    this.pinPhase.set(id, failedPhase);
    item.status = "failed";
    if (item.lease) item.lease.state = "open";
    this.pinFailurePending = true;
    this.save();
    if (!this.owner) return;
    const priorFailures = this.outboxState.filter((row) => row.kind === "pin-failed" && (row.id === `pin-failed:${id}` || row.id.startsWith(`pin-failed:${id}:`))).length;
    await this.emit({
      id: priorFailures === 0 ? `pin-failed:${id}` : `pin-failed:${id}:${priorFailures}`,
      ...(item.jobId ? { jobId: item.jobId } : {}),
      to: this.owner,
      kind: "pin-failed",
      body: this.options.pinFailedBody ?? PIN_FAILED_BODY,
    });
    this.save();
  }

  pinAccepted(): boolean {
    const job = this.codeJob();
    const key = job ? this.pinKey(job) : undefined;
    if (!key) return false;
    const phase = this.pinPhase.get(key);
    if (phase === "failed" || phase === "undelivered") return false;
    if (phase === "accepted" || phase === "delivered") return true;
    return this.delivery(key) === "sent";
  }

  pinShownStatus(id: string): "sent" | "delivered" | "failed" | "undelivered" | undefined {
    const phase = this.pinPhase.get(id);
    if (phase === "delivered" || phase === "failed" || phase === "undelivered") return phase;
    if (phase === "accepted") return "sent";
    return undefined;
  }

  pullPinFailure(): boolean {
    if (!this.pinFailurePending) return false;
    this.pinFailurePending = false;
    this.save();
    return true;
  }

  rememberPin(pin: string): void {
    if (!this.pin) this.pin = pin;
  }

  saveArrival(minutes: number): boolean {
    const job = this.ordered().find((item) => !item.canceled && !item.declined && !item.done);
    if (!job) return false;
    job.arrivalAt = zonedInstant(job.cleanOn?.date ?? job.checkoutDate, hm(minutes), this.options.property.timeZone);
    this.save();
    return true;
  }

  canSendHostMessage(to: string): boolean {
    if (!this.enabled || this.optedOut || this.options.holdSends?.()) return false;
    if (to === "group") {
      if (!this.groupChat || !this.cleanerPhone) return false;
      const audience = this.groupAudience();
      return audience.includes(this.cleanerPhone) && audience.every((phone) => this.numberAllowed(phone));
    }
    const phone = parsePhone(to);
    if (!phone || phone === this.owner || !this.numberAllowed(phone)) return false;
    if (phone === this.cleanerPhone) return this.cleanerConsent === "in";
    const known = [...(this.groupChat?.extra ?? []), ...(this.messaging?.participants ?? [])].some((person) => parsePhone(person.phone) === phone);
    return known && this.participantConsent.get(phone) === "in";
  }

  async sendHostMessage(input: { to: string; body: string }): Promise<CleanerText | null> {
    const body = input.body.trim();
    if (!body || !this.canSendHostMessage(input.to)) return null;
    const id = `host-message:${randomUUID()}`;
    if (input.to === "group") {
      // The intro goes first, so it never trails a host message.
      await this.ensureIntro();
      const audience = this.groupAudience();
      const to = audience.find((phone) => phone === this.cleanerPhone) ?? audience[0];
      if (!to) return null;
      return this.emit({ id, to, body, kind: "host-message", channel: "group", audience });
    }
    const to = parsePhone(input.to);
    if (!to) return null;
    return this.emit({ id, to, body, kind: "host-message" });
  }

  groupMembers(): string[] {
    return this.groupChat ? [...this.groupAudience()].sort() : [];
  }

  hostMessagesSince(since: Date): number {
    const after = since.getTime();
    return this.outboxState.filter((item) => item.kind === "host-message" && item.status === "sent" && item.lease && Date.parse(item.lease.at) > after).length;
  }

  private recordClearance(job: Job): void {
    const checkout = this.latestFact(job.id, "checkout");
    if (!checkout || this.cleared(job, checkout)) return;
    this.clearances.push({ jobId: job.id, checkoutDate: job.checkoutDate, minutes: checkout.minutes, hostVersion: checkout.version, at: this.now().toISOString() });
  }

  private dropClearance(jobId: string): void {
    this.clearances = this.clearances.filter((item) => item.jobId !== jobId);
  }

  private cancelUnsentPin(jobId: string): void {
    for (const item of this.outboxState) {
      if (item.jobId !== jobId || item.status === "sent") continue;
      if (item.kind === "pin" || item.kind === "pin-failed" || item.kind === "pin-notice" || item.kind === "pin-held") item.status = "canceled";
    }
  }

  /** True when `ymd` is an earlier day than today in the property's time zone. */
  private beforeToday(ymd: string): boolean {
    return this.now().getTime() >= Date.parse(zonedInstant(addCalendarDays(ymd, 1), "00:00", this.options.property.timeZone));
  }

  /** When this cleaning starts: its moved day and time, else its checkout. */
  private cleaningStart(job: Job, checkout: HostFact): { date: string; minutes: number } {
    return job.cleanOn ?? { date: job.checkoutDate, minutes: checkout.minutes };
  }

  /** True when the cleaner hasn't been told about the latest move (or that a move was dropped). */
  private moveDrift(job: Job): boolean {
    if (!job.announced) return false;
    return (job.announced.move ?? 0) !== (job.moveRound ?? 0);
  }

  /** True while a moved cleaning's start is still ahead. */
  private beforeMovedStart(job: Job): boolean {
    if (!job.cleanOn) return false;
    return this.now().getTime() < Date.parse(zonedInstant(job.cleanOn.date, hm(job.cleanOn.minutes), this.options.property.timeZone));
  }

  /**
   * Why a start doesn't fit this cleaning's gap: before its checkout, too close to (or past) the next
   * check-in, more than MOVE_MAX_DAYS past checkout with no next check-in, or (when `now` is checked) already past.
   */
  private moveRefusal(job: Job, date: string, minutes: number, checkNow: boolean): MoveRefusal | undefined {
    const zone = this.options.property.timeZone;
    const checkout = this.latestFact(job.id, "checkout");
    if (!checkout || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(minutes) || minutes < 0 || minutes >= 24 * 60) return "before-checkout";
    const start = Date.parse(zonedInstant(date, hm(minutes), zone));
    if (Number.isNaN(start)) return "before-checkout";
    if (start < Date.parse(zonedInstant(job.checkoutDate, hm(checkout.minutes), zone))) return "before-checkout";
    if (job.nextCheckInDate) {
      const checkin = this.latestFact(job.id, "checkin")?.minutes ?? this.defaultCheckIn;
      if (start > Date.parse(zonedInstant(job.nextCheckInDate, hm(checkin), zone)) - MOVE_CHECK_IN_LEAD_MS) return "into-check-in";
    } else if (date > (this.options.moveUntil?.(job.checkoutDate) ?? addCalendarDays(job.checkoutDate, MOVE_MAX_DAYS))) return "too-far";
    if (checkNow && start <= this.now().getTime()) return "past";
    return undefined;
  }

  /** Drops a move that no longer fits. The new round asks the cleaner again, at checkout. */
  private dropMove(job: Job): void {
    delete job.cleanOn;
    job.moveRound = (job.moveRound ?? 0) + 1;
    this.cancelPendingReminders(job.id);
    this.cancelUnsentPin(job.id);
  }

  private checkoutReached(job: Job): boolean {
    const checkout = this.latestFact(job.id, "checkout");
    if (!checkout) return false;
    return this.now().getTime() >= Date.parse(zonedInstant(job.checkoutDate, hm(checkout.minutes), this.options.property.timeZone));
  }

  /** The visit log's role for a phone. */
  private visitRole(phone: string, group?: boolean): MessageRole {
    if (group) return "group";
    if (phone === this.cleanerPhone) return "cleaner";
    if (phone === this.owner) return "host";
    return "observer";
  }

  /**
   * Visit records (#237): one inbound text, labeled "done" when it finished a cleaning, "start" when it started one,
   * else "other", with the door code and every digit run taken out. A failure to write never stops the engine.
   */
  private logInbound(input: InboundText, from: string, before: Map<string, { startedAt?: string; doneAt?: string }>): void {
    const log = this.options.visits?.log;
    if (!log) return;
    try {
      let label = "other";
      let job = this.jobsState.find((item) => item.doneAt && item.doneAt !== before.get(item.id)?.doneAt);
      if (job) label = "done";
      else {
        job = this.jobsState.find((item) => item.startedAt && item.startedAt !== before.get(item.id)?.startedAt);
        if (job) label = "start";
        else job = this.progressJob();
      }
      log.append(
        {
          type: "message",
          id: messageEventId("in", input.id),
          at: this.now().toISOString(),
          direction: "in",
          role: this.visitRole(from),
          personKey: log.personKey(from),
          ...(job ? { visit: cleaningVisit(job.id) } : {}),
          label,
          body: input.text,
        },
        (text) => this.redact(text),
      );
    } catch {
      // The log is a record, not a gate.
    }
  }

  /** Visit records (#237): one text that went out. The door code text is logged by what it was, with no body. */
  private logOutbound(draft: Draft): void {
    const log = this.options.visits?.log;
    if (!log) return;
    try {
      const to = draft.channel === "group" ? undefined : draft.to;
      log.append(
        {
          type: "message",
          id: messageEventId("out", draft.id),
          at: this.now().toISOString(),
          direction: "out",
          role: this.visitRole(draft.to, draft.channel === "group"),
          ...(to ? { personKey: log.personKey(to) } : {}),
          ...(draft.jobId ? { visit: cleaningVisit(draft.jobId) } : {}),
          label: draft.kind === "pin" ? "door-code" : draft.kind,
          ...(draft.kind === "pin" ? {} : { body: draft.body }),
        },
        (text) => this.redact(text),
      );
    } catch {
      // The log is a record, not a gate.
    }
  }

  /** The last window logged per visit, so a window is written only when it changed. Read once from the log. */
  private visitWindowSigs?: Map<string, string>;

  /** A cleaning's window: from checkout to the same-day check-in, else to 8 PM. Undefined without a checkout time. */
  private visitWindowOf(job: Job): Omit<WindowEvent, "id" | "at"> | undefined {
    const timeZone = this.options.property.timeZone;
    const checkout = this.latestFact(job.id, "checkout")?.minutes ?? this.defaultCheckout;
    // A moved cleaning's window is its moved day, from its moved start.
    const day = job.cleanOn?.date ?? job.checkoutDate;
    const from = zonedInstant(day, hm(job.cleanOn?.minutes ?? checkout), timeZone);
    const checkIn = job.nextCheckInDate ? zonedInstant(job.nextCheckInDate, hm(this.latestFact(job.id, "checkin")?.minutes ?? this.defaultCheckIn), timeZone) : undefined;
    const sameDay = job.cleanOn ? job.nextCheckInDate === day : job.sameDay;
    let until = sameDay && checkIn ? checkIn : zonedInstant(day, "20:00", timeZone);
    // A late checkout past 8 PM still gets a window: two hours from checkout.
    if (Date.parse(until) <= Date.parse(from)) until = new Date(Date.parse(from) + 2 * 3_600_000).toISOString();
    return {
      type: "visit-window",
      visit: cleaningVisit(job.id),
      kind: "cleaning",
      from,
      until,
      expectedAt: job.arrivalAt ?? from,
      sameDay,
      ...(checkIn ? { checkIn } : {}),
      who: { role: "cleaner", name: this.options.visits?.cleanerName?.trim() || "The cleaner" },
    };
  }

  /**
   * Visit records (#237): writes each cleaning's window when it's set or moved (a booking email, the host's time, a
   * late checkout, an arrival time), and a cancel when a cleaning is called off. Never stops the engine.
   */
  private syncVisitWindows(): void {
    const log = this.options.visits?.log;
    if (!log) return;
    try {
      if (!this.visitWindowSigs) {
        this.visitWindowSigs = new Map();
        for (const event of log.read()) {
          if (event.type === "visit-window") this.visitWindowSigs.set(event.visit, windowSig(event));
          else if (event.type === "visit-cancelled") this.visitWindowSigs.set(event.visit, "cancelled");
        }
      }
      const at = this.now().toISOString();
      for (const job of this.jobsState) {
        const visit = cleaningVisit(job.id);
        const last = this.visitWindowSigs.get(visit);
        if (job.canceled || job.declined) {
          if (last !== undefined && last !== "cancelled" && log.append({ type: "visit-cancelled", id: `cancel:${visit}:${at}`, at, visit })) this.visitWindowSigs.set(visit, "cancelled");
          continue;
        }
        // A finished cleaning's window is history: a later change of cleaner or of the usual times doesn't rewrite it (#240).
        if (job.done && last !== undefined && last !== "cancelled") continue;
        const window = this.visitWindowOf(job);
        if (!window) continue;
        const sig = windowSig(window);
        if (last === sig) continue;
        if (log.append({ ...window, id: `window:${visit}:${at}`, at })) this.visitWindowSigs.set(visit, sig);
      }
    } catch {
      // The log is a record, not a gate.
    }
  }

  /**
   * Visit records' clock pass (#237): with a connected lock, the late text to the cleaner, and the host's notes (the
   * next check-in at risk, a no-show, arrival-day readiness, a stray entry). Each goes once under its own id, through
   * the same send path as every other text. Without a lock, nothing is due.
   */
  private async visitPass(): Promise<CleanerText[]> {
    const visits = this.options.visits;
    if (!visits?.notify) return [];
    let items;
    try {
      const timeZone = this.options.property.timeZone;
      const derived = buildVisits(visits.log.read(), { timeZone, codeNames: visits.log.codeNames(), now: this.now(), cameras: visits.cameras === true });
      items = cleaningDue(derived, {
        now: this.now(),
        timeZone,
        address: this.options.property.address,
        ...(visits.cleanerName ? { cleanerName: visits.cleanerName } : {}),
        sent: (id) => this.delivery(id) === "sent",
      });
    } catch {
      return [];
    }
    const sent: CleanerText[] = [];
    for (const item of items) {
      const status = this.delivery(item.id);
      if (status === "sent" || status === "canceled") continue;
      if (item.to === "cleaner") {
        const job = this.jobsState.find((entry) => entry.id === item.jobId);
        if (!job || job.done || job.canceled || job.declined || this.inQuietHours()) continue;
        // Only the opted-in, approved cleaner, one-to-one.
        const to = this.cleanerRecord()?.phone;
        if (!to || this.cleanerConsent !== "in" || !this.options.cleaner.approved) continue;
        const text = await this.emit({ id: item.id, jobId: item.jobId!, to, kind: "late-ask", body: item.body });
        if (text) sent.push(text);
      } else {
        if (!this.owner) continue;
        const text = await this.emit({ id: item.id, ...(item.jobId ? { jobId: item.jobId } : {}), to: this.owner, kind: "visit-note", body: item.body });
        if (text) sent.push(text);
      }
    }
    return sent;
  }

  private redact(body: string): string {
    let out = body;
    // Longest first, so a code holding a shorter one is redacted whole.
    for (const code of this.guardCodes().sort((a, b) => b.length - a.length)) if (out.includes(code)) out = out.split(code).join("[redacted]");
    return out;
  }

  /**
   * Every code the leak checks guard: the engine's own and, on connected locks, each live per-visit
   * code and backup code the port gives for checks. Never sent.
   */
  private guardCodes(): string[] {
    const codes = new Set<string>();
    if (this.pin) codes.add(this.pin);
    let more: string[] = [];
    try {
      more = this.access?.codesForChecks?.() ?? [];
    } catch {
      more = [];
    }
    for (const code of more) if (/^\d{4,8}$/.test(code)) codes.add(code);
    return [...codes];
  }

  private holdsAnyCode(text: string): boolean {
    return this.guardCodes().some((code) => text.includes(code));
  }

  private load(): void {
    if (!this.file || !existsSync(this.file)) return;
    this.storeLoaded = true;
    const parsed = JSON.parse(readFileSync(this.file, "utf8")) as StoreFile;
    if (parsed.schemaVersion !== 1) throw new Error("Cleaner Core store is not version 1.");
    const mine = sliceForTenant(parsed, this.tenantId);
    if (!mine) return;
    // An older store's plaintext pin or sealed code is never read, and the next save leaves it out:
    // the code comes only from access.
    const record = JSON.parse(JSON.stringify(mine)) as Stored & { pin?: unknown };
    delete record.pin;
    this.jobsState = record.jobs.map((job) => {
      const { checkInDate, ...rest } = job;
      return { ...rest, ...(typeof checkInDate === "string" ? { checkInDate } : {}), started: job.started === true, done: job.done === true };
    });
    this.hostFacts = record.hostFacts;
    this.clearedHostFacts = record.clearedHostFacts ?? [];
    this.tombstones = record.tombstones;
    this.outboxState = record.outbox;
    this.inboundIds = record.inboundIds;
    this.hadStoredConsent = record.cleanerConsent === "pending" || record.cleanerConsent === "in" || record.cleanerConsent === "out";
    this.transcriptState = record.transcript;
    this.optedOut = record.optedOut;
    this.injurySent = record.injurySent;
    this.blockState = record.blocks;
    this.cleanerConsent = record.cleanerConsent ?? "pending";
    this.clearances = record.clearances ?? [];
    this.session = record.onboarding;
    if (record.origin === "onboarding") this.origin = "onboarding";
    if (record.activated === true) this.activated = true;
    if (record.isolate === true) this.isolate = true;
    // Quiet hours passed in by the caller (a window, or null for none) are the saved setting. A stored window counts only when none are passed.
    if (record.quietFrom && record.quietUntil && this.options.quietHours === undefined) this.quiet = { from: record.quietFrom, until: record.quietUntil };
    for (const person of record.participantConsent ?? []) this.participantConsent.set(person.phone, person.consent);
    if (this.origin === "onboarding" && !this.activated) this.everConsented = false;
    this.sourceRecords = record.sourceRecords ?? [];
    this.latest.clear();
    for (const snapshot of Object.values(record.snapshots ?? {})) {
      if (isSnapshot(snapshot)) this.latest.set(snapshot.sourceId, snapshot);
    }
    this.reviewItems = record.reviews ?? [];
    this.auditLog = record.audit ?? [];
    this.counters = { ...emptyCounters(), ...record.counters };
    if (record.hostGroup === "pending" || record.hostGroup === "in" || record.hostGroup === "out") {
      this.hostGroup = record.hostGroup;
      this.hostGroupSaved = true;
    }
    if (record.problemHold === true) this.problemHold = true;
    if (typeof record.heldAt === "string") this.heldAt = record.heldAt;
    if (record.ownerOptedOut === true) this.ownerOptedOut = true;
    if (record.holdCause === "cleaner" || record.holdCause === "owner" || record.holdCause === "injury") this.holdCause = record.holdCause;
    if (record.pinFailurePending === true) this.pinFailurePending = true;
    for (const pin of record.pinPhase ?? []) {
      if (pin.phase === "accepted" || pin.phase === "delivered" || pin.phase === "failed" || pin.phase === "undelivered") {
        this.pinPhase.set(pin.id, pin.phase);
      }
    }
    if (record.groupPinTerminal === true) this.groupPinTerminal = true;
    if (typeof record.lastIntro === "string") this.lastIntro = record.lastIntro;
    else {
      // A store from before this field: the last intro row names the last introduced membership.
      const last = [...(record.outbox ?? [])].reverse().find((item) => item.kind === "intro" && item.id.startsWith("intro:"));
      if (last) this.lastIntro = last.id.slice("intro:".length).split(":")[0];
    }
    this.hostNoteState = (record.hostNotes ?? []).filter((note) => typeof note?.id === "string" && typeof note?.body === "string");
  }

  private save(): void {
    this.syncVisitWindows();
    if (!this.file) return;
    const mine: Stored = {
      schemaVersion: 1,
      tenantId: this.tenantId,
      jobs: this.jobsState,
      hostFacts: this.hostFacts,
      ...(this.clearedHostFacts.length > 0 ? { clearedHostFacts: this.clearedHostFacts } : {}),
      tombstones: this.tombstones,
      outbox: this.outboxState,
      inboundIds: this.inboundIds,
      transcript: this.transcriptState,
      optedOut: this.optedOut,
      injurySent: this.injurySent,
      blocks: this.blockState,
      cleanerConsent: this.cleanerConsent,
      clearances: this.clearances,
      ...(this.session ? { onboarding: this.session } : {}),
      ...(this.origin ? { origin: this.origin } : {}),
      ...(this.activated ? { activated: true } : {}),
      ...(this.isolate ? { isolate: true } : {}),
      ...(this.quiet ? { quietFrom: this.quiet.from, quietUntil: this.quiet.until } : {}),
      ...(this.participantConsent.size > 0
        ? { participantConsent: [...this.participantConsent].map(([phone, consent]) => ({ phone, consent })) }
        : {}),
      ...(this.sourceRecords.length > 0 ? { sourceRecords: this.sourceRecords } : {}),
      ...(this.latest.size > 0 ? { snapshots: Object.fromEntries(this.latest) } : {}),
      ...(this.reviewItems.length > 0 ? { reviews: this.reviewItems } : {}),
      ...(this.auditLog.length > 0 ? { audit: this.auditLog } : {}),
      counters: this.counters,
      ...(this.groupChat ? { hostGroup: this.hostGroup, groupPinTerminal: this.groupPinTerminal, ...(this.lastIntro ? { lastIntro: this.lastIntro } : {}) } : {}),
      ...(this.problemHold ? { problemHold: true } : {}),
      ...(this.problemHold && this.heldAt ? { heldAt: this.heldAt } : {}),
      ...(this.ownerOptedOut ? { ownerOptedOut: true } : {}),
      ...(this.holdCause ? { holdCause: this.holdCause } : {}),
      ...(this.pinFailurePending ? { pinFailurePending: true } : {}),
      ...(this.pinPhase.size > 0 ? { pinPhase: [...this.pinPhase].map(([id, phase]) => ({ id, phase })) } : {}),
      ...(this.hostNoteState.length > 0 ? { hostNotes: this.hostNoteState } : {}),
    };
    const existing = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as StoreFile) : undefined;
    if (existing && existing.schemaVersion !== 1) throw new Error("Cleaner Core store is not version 1.");
    const json = JSON.stringify(mergeTenantSlice(existing, this.tenantId, mine));
    // The code as its own token. An id that only holds the digits (a SID, a UUID, a booking UID) is fine.
    if (this.guardCodes().some((code) => containsCodeToken(json, code))) throw new Error("The door code cannot be stored in plaintext.");
    writeFileAtomic(this.file, `${json}\n`);
    if (this.sqlite) mirrorStore(this.databasePath(), json);
  }

  async fileReview(kind: ReviewKind): Promise<ReceiveResult> {
    if (!this.enabled) return { handled: false, reason: "disabled", sent: [] };
    const alert = await this.openReview(kind, "host", true);
    return { handled: true, reason: "review", sent: alert ? [alert] : [] };
  }

  async replay(): Promise<{ sent: CleanerText[] }> {
    if (!this.enabled) return { sent: [] };
    const sent = await this.settleUncertain();
    for (const id of [...this.inboundIds]) {
      if (!this.owner) break;
      const result = await this.receive({ id, from: this.owner, text: "YES" });
      sent.push(...result.sent);
    }
    for (const item of [...this.outboxState]) {
      if (item.status !== "sent" && item.status !== "canceled") continue;
      if (item.lease?.state === "revoked" || item.lease?.state === "expired") continue;
      const text = await this.emit({
        id: item.id,
        to: item.to,
        kind: item.kind,
        body: item.body,
        ...(item.jobId ? { jobId: item.jobId } : {}),
      });
      if (text) sent.push(text);
    }
    this.audit("engine", "replay", 1, "replay");
    this.save();
    return { sent };
  }

  backup(dest: string): void {
    if (!this.file) throw new Error("Backup needs a data directory.");
    this.save();
    const json = readFileSync(this.file, "utf8");
    if (this.guardCodes().some((code) => containsCodeToken(json, code))) throw new Error("The door code cannot be stored in plaintext.");
    mirrorStore(this.databasePath(), json);
    snapshotStore(this.databasePath(), dest);
    this.audit("engine", "backup", 1, "backup");
    this.lastBackupAt = this.now().getTime();
    this.save();
  }

  restore(backupPath: string): void {
    if (!this.file) throw new Error("Restore needs a data directory.");
    restoreTenantSlice(this.file, backupPath, this.tenantId);
    this.load();
    this.audit("engine", "restore", 1, "restore");
    this.save();
  }

  health(): HealthReport {
    return {
      ok: true,
      sends: false,
      note: HEALTH_NOTE,
      openReviews: this.reviewItems.filter((item) => item.status === "open").length,
      staleSources: this.sourceRecords.filter((record) => this.freshness(record.fetchedAt) === "stale").length,
      counters: { ...this.counters },
      codeHandling: codeHandlingText(this.options.property.address),
    };
  }

  reviews(): ReviewItem[] {
    return this.reviewItems.map((item) => ({ ...item }));
  }

  auditTrail(): AuditEvent[] {
    return this.auditLog.map((item) => ({ ...item }));
  }

  sourceHealth(): SourceRecord[] {
    return this.sourceRecords.map((record) => ({
      ...record,
      freshness: this.freshness(record.fetchedAt),
    }));
  }

  revealPin(role: "cleaner" | "observer" | "owner" | "manager"): string | undefined {
    if (role !== "cleaner" || !this.options.cleaner.approved) return undefined;
    return this.pin;
  }

  stampFetchedAt(iso: string): void {
    this.nextFetchedAt = iso;
  }

  private databasePath(): string {
    if (!this.file) throw new Error("Backup needs a data directory.");
    return join(dirname(this.file), "cleaner-core.db");
  }

  private stamp(snapshot: SourceSnapshot): SourceSnapshot {
    const fetchedAt = this.nextFetchedAt ?? snapshot.fetchedAt ?? (this.watchFreshness ? this.now().toISOString() : undefined);
    this.nextFetchedAt = undefined;
    return fetchedAt ? { ...snapshot, fetchedAt } : snapshot;
  }

  private rememberSource(snapshot: SourceSnapshot, interpretation: SourceRecord["interpretation"]): void {
    const parts = [
      ...snapshot.turnovers.map((turnover) => `${turnover.id}|${turnover.contentHash}|${turnover.sequence}`),
      ...snapshot.blocks.map((block) => `block|${block.uid}|${block.summary}`),
    ];
    const record: SourceRecord = {
      kind: snapshot.sourceId,
      fetchedAt: snapshot.fetchedAt ?? null,
      fingerprint: fingerprintOf(parts),
      freshness: this.freshness(snapshot.fetchedAt),
      interpretation,
    };
    this.sourceRecords = [...this.sourceRecords.filter((item) => item.kind !== snapshot.sourceId), record];
  }

  private sourceFeedStale(): boolean {
    if (!this.watchFreshness) return false;
    return this.sourceRecords.some((record) => this.freshness(record.fetchedAt) === "stale");
  }

  private async alertStale(): Promise<CleanerText | null> {
    const stale = this.sourceRecords.find((record) => this.freshness(record.fetchedAt) === "stale");
    return this.openReview("stale-source", `${stale?.kind ?? "feed"}:${stale?.fetchedAt ?? "none"}`, true);
  }

  private resolveKind(kind: ReviewKind): void {
    for (const item of this.reviewItems) {
      if (item.kind !== kind || item.status !== "open") continue;
      item.status = "resolved";
      item.version += 1;
      this.audit("engine", "review", item.version, `clear ${kind}`);
    }
  }

  private async settleUncertain(): Promise<CleanerText[]> {
    const sent: CleanerText[] = [];
    for (const item of this.outboxState) {
      if (item.status !== "uncertain") continue;
      if (item.lease?.state === "revoked" || item.lease?.state === "expired") continue;
      const alert = await this.openReview("uncertain-sms", item.id, true);
      if (alert) sent.push(alert);
    }
    return sent;
  }

  private async retryUncertain(inboundId: string): Promise<ReceiveResult> {
    const item = this.outboxState.find((row) => row.status === "uncertain" && (row.kind === "offer" || row.kind === "reminder"));
    const retryId = item ? `retry:${item.id}` : "";
    if (!item || this.delivery(retryId) === "sent") {
      this.inboundIds.push(inboundId);
      this.save();
      return { handled: true, reason: item ? "duplicate" : "ignored", sent: [] };
    }
    const kind = item.kind === "reminder" ? "reminder" : "offer";
    const addressed = addressCleaner(this.cleanerRecord(), { kind, body: item.body });
    if (!addressed) {
      this.inboundIds.push(inboundId);
      this.save();
      return { handled: true, reason: "ignored", sent: [] };
    }
    const text = await this.emitOne({
      id: retryId,
      ...(item.jobId ? { jobId: item.jobId } : {}),
      to: addressed.to,
      kind,
      body: addressed.body,
    });
    if (text) {
      item.status = "sent";
      if (item.lease) item.lease.state = "committed";
      if (kind === "offer" && item.jobId) {
        const job = this.jobsState.find((row) => row.id === item.jobId);
        if (job && !job.announced) job.announced = this.currentAnnouncement(job);
      }
    }
    this.inboundIds.push(inboundId);
    this.save();
    return { handled: true, reason: "retry", sent: text ? [text] : [] };
  }

  /** Who a host text tells them to talk to. */
  private helper(): string {
    return this.options.helperName ?? GROK_HELPER;
  }

  private reviewDetail(kind: ReviewKind, subject: string): ReviewDetail {
    if (kind !== "uncertain-sms" && kind !== "missed-reminder") return {};
    const item = this.outboxState.find((row) => row.id === subject);
    const job = (item?.jobId ? this.jobsState.find((row) => row.id === item.jobId) : undefined) ?? this.ordered()[0];
    const minutes = job ? (this.latestFact(job.id, "checkout")?.minutes ?? this.defaultCheckout) : this.defaultCheckout;
    const day = job
      ? this.clock(job.checkoutDate, minutes).day
      : formatWhen(this.now().toISOString(), this.options.property.timeZone).day;
    const about = kind === "missed-reminder" || item?.kind === "reminder" ? "reminder" : "offer";
    return { day, about };
  }

  private async openReview(kind: ReviewKind, subject: string, notify: boolean): Promise<CleanerText | null> {
    const id = reviewId(kind, subject);
    if (this.reviewItems.some((item) => item.id === id)) return null;
    const at = this.now().toISOString();
    this.reviewItems.push({ id, kind, subject, status: "open", at, version: 1 });
    this.audit("engine", "review", 1, `open ${kind}`);
    if (!notify || !this.owner || !this.enabled) {
      this.save();
      return null;
    }
    return this.emit({
      id,
      to: this.owner,
      kind: "review",
      body: reviewAlert(kind, this.options.property.address, this.reviewDetail(kind, subject), this.helper()),
    });
  }

  private audit(actor: string, source: string, version: number, reason: string): void {
    this.auditLog.push({ actor, source, version, reason, at: this.now().toISOString(), action: reason });
  }

  private maybeScheduledBackup(): void {
    if (!this.sqlite || !this.backupDir || !this.file) return;
    const due = this.now().getTime() - this.lastBackupAt >= GUESTY_POLL_MS;
    if (!due && this.lastBackupAt !== 0) return;
    mkdirSync(this.backupDir, { recursive: true });
    this.backup(join(this.backupDir, "scheduled.db"));
  }

  private logSend(kind: TextKind, outcome: string, to: string): void {
    if (!this.file || (!this.sqlite && !this.watchFreshness)) return;
    const line = JSON.stringify({
      at: this.now().toISOString(),
      tenant: this.tenantId,
      kind,
      outcome,
      to: redactPhone(to),
    });
    const secrets = this.guardCodes();
    appendFileSync(join(dirname(this.file), "cleaner-core.log"), `${redactLine(line, secrets)}\n`);
  }

  private redactInbound(text: string): string {
    return this.redact(text).replace(/door code\D*\d{4,8}/gi, "door code [redacted]");
  }

  private looksLikeCode(text: string): boolean {
    if (this.holdsAnyCode(text)) return true;
    return /door code\D*\d{4,8}/i.test(text);
  }

  private codeOnly(text: string): boolean {
    const stripped = this.redactInbound(text).replace(/\[redacted\]/g, "").replace(/door code/gi, "").replace(/[^a-z0-9]+/gi, "");
    return stripped.length === 0;
  }
}

/** How long after DONE the cleaner's reply still answers the supplies question. */
const SUPPLY_ANSWER_MS = 12 * 60 * 60_000;
const NOTHING_LOW = new Set(["none", "no", "nothing", "nope", "none thanks", "nothing thanks"]);

function emptyCounters(): Counters {
  return { sent: 0, failed: 0, uncertain: 0, canceled: 0, injury: 0, stop: 0, help: 0, polls: 0, pollFails: 0, pollDurationMs: 0 };
}

function minutesOf(hmText: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(hmText);
  if (!match) throw new Error("Bad local time");
  return Number(match[1]) * 60 + Number(match[2]);
}

/** What a window says, so the same window isn't written twice. */
function windowSig(window: Pick<WindowEvent, "from" | "until" | "expectedAt" | "sameDay" | "checkIn" | "who">): string {
  return JSON.stringify([window.from, window.until, window.expectedAt, window.sameDay, window.checkIn ?? null, window.who.name]);
}

function hm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function localDate(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}

function clockMinutes(text: string): number | undefined {
  const time = spokenTimes(normalize(text))[0];
  if (!time?.meridiem) return undefined;
  let hour = time.hour % 12;
  if (time.meridiem === "PM") hour += 12;
  return hour * 60 + time.minute;
}

export function isYes(text: string): boolean {
  return /^(yes|yep|yeah|y|ok|okay|sure)( please)?$/.test(stripFiller(normalize(text)));
}

function isNo(text: string): boolean {
  return /^(no|nope|nah)$/.test(stripFiller(normalize(text)));
}

/** A cleaner reply Cleaner Core answers itself. Anything else is left to Grok when it reads the messages. */
function isCleanerKeyword(text: string): boolean {
  return keywordOf(text) !== undefined || isYes(text) || isNo(text) || isDone(text);
}

/** The label Grok reads beside a message: what Cleaner Core did with it. */
function outcomeOf(result: ReceiveResult): MessageHandled {
  switch (result.reason) {
    case "opted-in":
      return "opted-in";
    case "scheduled":
      return "confirmed";
    case "declined":
      return "declined";
    case "done":
      return "done";
    case "stop":
      return "stop";
    case "start":
      return "start";
    case "emergency":
      return "injury";
    default:
      return "none";
  }
}

export function isDone(text: string): boolean {
  return stripFiller(normalize(text)) === "done";
}

export function isDeparture(text: string): boolean {
  const phrase = stripFiller(normalize(text)).replace(/^the\s+/, "");
  return phrase === "guests have left" || phrase === "guests left" || phrase === "they have left" || phrase === "they left" || phrase === "departed" || phrase === "left";
}

function isStoredSlice(value: unknown): value is Stored {
  if (!value || typeof value !== "object") return false;
  const record = value as Stored;
  return record.schemaVersion === 1 && Array.isArray(record.jobs) && Array.isArray(record.outbox);
}

function sliceOwnedBy(slice: Stored, tenantId: string): boolean {
  if (typeof slice.tenantId === "string" && slice.tenantId !== "" && slice.tenantId !== tenantId) return false;
  const known = SCRATCH_TENANTS.find((tenant) => tenant.id === tenantId);
  if (!known) return slice.tenantId === tenantId;
  const phones = slice.outbox.map((item) => item.to);
  if (phones.length === 0) return true;
  const other = phones.some((phone) => isOtherScratchTenantPhone(tenantId, phone));
  const own = phones.some((phone) => isTenantPhone(known, phone));
  return !(other && !own);
}

function foreignTenantId(slice: Stored): string {
  if (typeof slice.tenantId === "string" && slice.tenantId !== "") return slice.tenantId;
  const phones = new Set(slice.outbox.map((item) => item.to));
  const match = SCRATCH_TENANTS.find((tenant) => [tenant.ownerPhone, tenant.cleanerPhone, tenant.unapprovedPhone].some((phone) => phones.has(phone)));
  return match?.id ?? "scratch-lane";
}

function aliasesOf(job: Job): string[] {
  return job.aliases && job.aliases.includes(job.id) ? job.aliases : [job.id, ...(job.aliases ?? [])];
}

/** The confirm text's outbox id. It is stored, and confirmSent finds the confirm by it, so it must stay the same. */
function confirmId(job: Job, minutes: number): string {
  // A moved cleaning needs its own YES: each move round has its own confirm. Unmoved ids are unchanged.
  return `confirm:${job.id}:${job.checkoutDate}:${minutes}:${job.nextCheckInDate ?? ""}${job.moveRound ? `:m${job.moveRound}` : ""}${returnSuffix(job)}`;
}

/** A cleaning that came back after it was called off (#324) needs its own offer and YES. Ids of one that never did are unchanged. */
function returnSuffix(job: Job): string {
  return job.returnRound ? `:b${job.returnRound}` : "";
}

/** The read lists this job's booking: a stay or a merged source UID is one the job was read under. */
function listsJob(normalized: NormalizedSources, job: Job): boolean {
  const known = new Set(aliasesOf(job));
  if (normalized.feed.turnovers.some((turnover) => known.has(turnover.id))) return true;
  return normalized.provenance.some((item) => item.sources.some((source) => known.has(source.uid)));
}

/** A saved snapshot is used only when it has the shape the engine wrote. */
function isSnapshot(value: unknown): value is SourceSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<SourceSnapshot>;
  return (
    typeof snapshot.sourceId === "string" &&
    snapshot.sourceId !== "" &&
    typeof snapshot.kind === "string" &&
    (BOOKING_SOURCE_KINDS as readonly string[]).includes(snapshot.kind) &&
    typeof snapshot.tenantId === "string" &&
    Array.isArray(snapshot.turnovers) &&
    Array.isArray(snapshot.blocks)
  );
}

/**
 * The consent saved in an engine's store, read without opening the engine: the cleaner's and each
 * contact's. Undefined when there is no store, or it can't be read.
 */
export function storedConsent(dataDir: string, tenantId: string): { cleaner?: "pending" | "in" | "out"; participants: { phone: string; consent: "pending" | "in" | "out" }[] } | undefined {
  const path = join(dataDir, "cleaner-core.json");
  if (!existsSync(path)) return undefined;
  try {
    const slice = sliceForTenant(JSON.parse(readFileSync(path, "utf8")) as StoreFile, tenantId);
    if (!slice) return undefined;
    return { ...(slice.cleanerConsent ? { cleaner: slice.cleanerConsent } : {}), participants: slice.participantConsent ?? [] };
  } catch {
    return undefined;
  }
}

function sliceForTenant(file: StoreFile, tenantId: string): Stored | undefined {
  if (file.tenants && typeof file.tenants === "object") {
    const slice = file.tenants[tenantId];
    return isStoredSlice(slice) ? slice : undefined;
  }
  if (typeof file.tenantId === "string" && file.tenantId !== tenantId) return undefined;
  if (!isStoredSlice(file)) return undefined;
  if (!sliceOwnedBy(file, tenantId)) return undefined;
  return file;
}

function otherSlices(file: StoreFile | undefined, tenantId: string): Record<string, Stored> {
  if (!file || file.schemaVersion !== 1) return {};
  if (file.tenants && typeof file.tenants === "object") {
    const rest: Record<string, Stored> = {};
    for (const [key, value] of Object.entries(file.tenants)) {
      if (key === tenantId || !isStoredSlice(value)) continue;
      rest[key] = value;
    }
    return rest;
  }
  if (!isStoredSlice(file)) return {};
  if (sliceOwnedBy(file, tenantId)) return {};
  const key = foreignTenantId(file);
  if (key === tenantId) return {};
  return { [key]: { ...file, tenantId: key } };
}

function mergeTenantSlice(existing: StoreFile | undefined, tenantId: string, mine: Stored): StoreFile {
  const others = otherSlices(existing, tenantId);
  if (Object.keys(others).length === 0) return mine;
  return { schemaVersion: 1, tenants: { ...others, [tenantId]: { ...mine, tenantId } } };
}

function withChannelPrefix(body: string, channel: "group" | "mirror"): string {
  const prefix = channel === "group" ? GROUP_PREFIX : MIRROR_PREFIX;
  return body.startsWith(prefix) ? body : `${prefix}${body}`;
}

function messagingNote(requested: "cleaner-only" | "group", actual: "cleaner-only" | "native" | "mirrored", capable: boolean, excluded: string[]): string | undefined {
  if (requested !== "group") return undefined;
  if (actual === "native") return "This is a group text.";
  if (!capable) return "Group texting isn't available on this number, so I mirrored the cleaner texts instead of starting a group.";
  if (excluded.length === 1) return `I left ${excluded[0]} out because that number has not opted in.`;
  if (excluded.length > 1) return `I left ${excluded.join(", ")} out because those numbers have not opted in.`;
  return "Group texting isn't available on this number, so I mirrored the cleaner texts instead of starting a group.";
}
