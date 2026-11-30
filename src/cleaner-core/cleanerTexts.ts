import { GROK_HELPER } from "./assistant";
/**
 * The only place a cleaning offer, reminder, or door code is addressed.
 * The recipient is the property's opted-in cleaner record. There is no phone
 * argument and no fallback to the host.
 */

export interface OptedInCleaner {
  readonly phone: string;
  readonly approved: true;
  readonly consent: "in";
}

export type CleanerTextKind = "offer" | "reminder" | "pin";

export interface AddressedCleanerText {
  to: string;
  kind: CleanerTextKind;
  body: string;
}

/** Turns the stored cleaner record into the only recipient a cleaner text can name. */
export function asOptedInCleaner(record: {
  phone: string | undefined;
  approved: boolean;
  consent: "pending" | "in" | "out";
}): OptedInCleaner | undefined {
  if (!record.phone || record.approved !== true || record.consent !== "in") return undefined;
  return { phone: record.phone, approved: true, consent: "in" };
}

/** Addresses one cleaner text. No record means no text. */
export function addressCleaner(
  cleaner: OptedInCleaner | undefined,
  message: { kind: CleanerTextKind; body: string },
): AddressedCleanerText | null {
  if (!cleaner) return null;
  return { to: cleaner.phone, kind: message.kind, body: message.body };
}

const OFFER_ASK = "Reply YES to schedule it, or STOP to opt out.";
const OFFER_WAIT = "The cleaner will reply to confirm.";

export function offerBody(
  address: string,
  checkout: { day: string; time: string },
  next: { day: string; time: string } | null,
  sameDay: boolean,
): string {
  const guest = !next ? "" : sameDay || next.day === checkout.day ? `, next guest ${next.time}` : `, next guest ${next.day} at ${next.time}`;
  return `Turnover at ${address} on ${checkout.day}. Checkout ${checkout.time}${guest}. ${OFFER_ASK}`;
}

const HOST_NOTE = " Note from the host: ";

/** A text with the host's saved other instructions at the end. Without any, the text is unchanged. */
export function withHostNote(body: string, instructions: string | undefined): string {
  const note = instructions?.trim();
  return note ? `${body}${HOST_NOTE}${note}` : body;
}

/** The text an offer adds after Cleaner Core's own words: the host's note, or nothing. */
export function hostNoteOf(body: string): string {
  const index = body.indexOf(HOST_NOTE);
  return index < 0 ? "" : body.slice(index);
}

/**
 * Offer copies drop the YES ask. The cleaner is the only person who can confirm. The host's note,
 * when there is one, stays after it.
 */
export function offerForOthers(body: string): string {
  const note = hostNoteOf(body);
  const own = body.slice(0, body.length - note.length);
  return own.endsWith(OFFER_ASK) ? `${own.slice(0, -OFFER_ASK.length)}${OFFER_WAIT}${note}` : body;
}

/**
 * The offer as it goes into the group: the YES ask names the cleaner, since the host reads it too.
 * The group's intro already says how to leave, so the offer drops the STOP ask. The host's note,
 * when there is one, stays after it.
 */
export function groupOfferBody(cleanerName: string, body: string): string {
  const note = hostNoteOf(body);
  const own = body.slice(0, body.length - note.length);
  return own.endsWith(OFFER_ASK) ? `${own.slice(0, -OFFER_ASK.length)}${cleanerName}, reply YES to schedule it.${note}` : body;
}

/**
 * A group text without Cleaner Core's STOP ask. Only the first text in the group (the intro) says how to
 * leave, so later texts don't end on STOP. STOP still works. The host's note is left as it is.
 */
export function withoutStopAsk(body: string): string {
  const note = hostNoteOf(body);
  const own = body.slice(0, body.length - note.length);
  return `${own.replace(/, or STOP to opt out\./g, ".").replace(/ ?Reply STOP to opt out\./g, "").trim()}${note}`;
}

/** The checklist, after the private code. Each item loses a trailing period or semicolon. */
export function checklistBody(name: string, items: readonly string[]): string {
  const list = items.map((item) => item.trim().replace(/[.;]+$/, "")).join("; ");
  return `Checklist for ${name}: ${list}. Send photos, then reply DONE when finished.`;
}

export const PHOTO_FIRST = "Please send a photo of the finished rooms, then reply DONE.";

/** DONE's question when the cleaner was sent a checklist. The job is done only after YES. */
export const CHECKLIST_ASK = "Before I mark it done: is everything on the checklist I sent finished? Reply YES or NO.";

/** Supply Core's question right after the door code, when the host chose to ask as the cleaner arrives. */
export const SUPPLY_ARRIVAL_ASK = "Supply check: anything running low? Reply with what's low, or NONE, so it can be delivered while you're there.";

/** The done text when Supply Core is on: the cleaner is asked once what's running low. */
export const SUPPLY_DONE_ASK = "Thanks, cleaning marked done. Anything running low? Reply with what's low, or NONE.";

/** The first word of the cleaner's saved name, or undefined when none is saved. */
export function firstNameOf(name: string | undefined): string | undefined {
  return name?.trim().split(/\s+/)[0] || undefined;
}

/** The ask after the question: "{First name}, reply with ..." or, with no name saved, "Reply with ...". */
function replyAsk(firstName: string | undefined): string {
  const name = firstNameOf(firstName);
  return `${name ? `${name}, reply` : "Reply"} with what you noticed (a photo helps), or NONE.`;
}

/** The done text when Fixer Core asks the cleaner about repairs and Supply Core is off. */
export function repairDoneAsk(firstName?: string): string {
  return `Thanks, cleaning marked done. Anything broken? ${replyAsk(firstName)}`;
}

/** The done text when the cleaner is asked about both supplies and repairs. */
export function supplyRepairDoneAsk(firstName?: string): string {
  return `Thanks, cleaning marked done. Anything running low or broken? ${replyAsk(firstName)}`;
}

/** The reply to the cleaner's supplies answer. */
export const SUPPLY_NOTED = "Thanks, noted.";

/** The reply to NO: the cleaning stays open. */
export const CHECKLIST_NOT_DONE = "No problem. Finish up and reply DONE when everything's done.";

export function reminderBody(address: string, when: { day: string; time: string }, privateTurn: boolean): string {
  return privateTurn
    ? `Reminder: cleaning at ${address} is ${when.day} at ${when.time}.`
    : `Reminder: checkout at ${address} is ${when.day} at ${when.time}. Reply STOP to opt out.`;
}

/**
 * A cleaning the host moved to another day or time between checkout and the next check-in
 * (move_cleaning). It asks for YES again, as an offer does: only the cleaner's YES puts them on it.
 */
export function movedCleaningBody(address: string, when: { day: string; time: string }, afterCode = false): string {
  // After the door code went out, the cleaner is told not to use it: a code comes again at the new time.
  const code = afterCode ? " Don't use the earlier door code. You'll get the door code again at that time." : "";
  return `Update: the cleaning at ${address} is now ${when.day} at ${when.time}.${code} Reply YES to take it, or NO if you can't.`;
}

/** "Wednesday, Dec 2 to Friday, Dec 4", or one day. */
function blockDays(f: { first: string; last: string }): string {
  return f.first === f.last ? f.first : `${f.first} to ${f.last}`;
}

/**
 * Host note (#243): a repair block comes after this cleaning's checkout, so the clean should come after the repairs.
 * It moves only with move_cleaning, on the host's yes, and the cleaner's YES to the update.
 */
export function repairBlockMoveNote(f: { name: string; first: string; last: string; checkout: string; when: { day: string; time: string } }): string {
  return `At ${f.name}, the repairs on ${blockDays(f)} come after the ${f.checkout} checkout, so the cleaning would be done before the crew. Move it to ${f.when.day} at ${f.when.time}, after the repairs? The cleaner gets an update and has to reply YES.`;
}

/** Host note (#243): a repair block leaves no time to clean after it before the next guests. */
export function repairBlockNoRoomNote(f: { name: string; first: string; last: string; checkout: string; checkIn?: { day: string; time: string } }): string {
  const next = f.checkIn ? `the next guests check in ${f.checkIn.day} at ${f.checkIn.time}` : "the next guests check in";
  return `At ${f.name}, the repairs on ${blockDays(f)} come after the ${f.checkout} checkout, and ${next}. That leaves under 3 hours to clean after the repairs. Decide whether the repairs end a day sooner or the crew leaves it ready.`;
}

/** The scheduled reminder. It names the checkout and asks the cleaner when they plan to arrive. */
export function arrivalReminderBody(address: string, when: { day: string; time: string }): string {
  return `Reminder: cleaning at ${address} on ${when.day}. Checkout is ${when.time}. What time do you plan to arrive?`;
}

/** The reminder for a cleaning the host moved (move_cleaning): it names the moved start, never the checkout. */
export function movedReminderBody(address: string, when: { day: string; time: string }, asksArrival: boolean): string {
  return asksArrival
    ? `Reminder: cleaning at ${address} on ${when.day}, starting ${when.time}. What time do you plan to arrive?`
    : `Reminder: cleaning at ${address} is ${when.day} at ${when.time}.`;
}

/** The new-booking question for the host when the property's usual times are saved. */
export function usualTimesAsk(name: string, checkInDay: string, checkoutDay: string, checkout: string, checkIn: string): string {
  return `New booking at ${name}: check-in ${checkInDay}, checkout ${checkoutDay}. Use the usual ${checkout} checkout and ${checkIn} check-in?`;
}

export function doorCodeBody(address: string, code: string, lockLocation?: string, doors?: readonly { door: string; code: string }[]): string {
  if (doors && doors.length > 1) return `Guests have left ${address}. Door codes: ${doorCodeList(doors)}. These codes are only for you. Reply DONE when the cleaning is finished.`;
  const label = lockLocation ? `Door code for the ${lockLocation}` : "Door code";
  return `Guests have left ${address}. ${label}: ${code}. This code is only for you. Reply DONE when the cleaning is finished.`;
}

/** Each door's code by name, when one door of several fell back to a backup code: "Front door: 1, Side gate: 2". */
export function doorCodeList(doors: readonly { door: string; code: string }[]): string {
  return doors.map((item) => `${item.door}: ${item.code}`).join(", ");
}

/** The door code as the group reads it: it names the cleaner and does not say the code is private. */
export function groupDoorCodeBody(address: string, code: string, cleanerName: string, lockLocation?: string, doors?: readonly { door: string; code: string }[]): string {
  if (doors && doors.length > 1) return `Guests have left ${address}. Door codes: ${doorCodeList(doors)}. ${cleanerName}, reply DONE when the cleaning is finished.`;
  const label = lockLocation ? `Door code for the ${lockLocation}` : "Door code";
  return `Guests have left ${address}. ${label}: ${code}. ${cleanerName}, reply DONE when the cleaning is finished.`;
}

/** The host's note while a cleaning waits for the cleaner's first YES. Nothing is on hold, and the host has nothing to do. */
export function waitingForYesNote(address: string): string {
  return `The cleaning at ${address} is waiting for the cleaner to reply YES.`;
}

export function holdNote(address: string): string {
  return `The cleaning at ${address} is on hold until the cleaner replies YES.`;
}

export function jobHoldLine(address: string): string {
  return `The cleaning at ${address} is on hold.`;
}

export function cleanerOptOutHold(address: string, helper = GROK_HELPER): string {
  return `The cleaner opted out of cleaning texts for ${address}, so the cleaning is on hold. Find another cleaner or reach them directly, then tell ${helper} to restart it.`;
}

export function injuryHoldLine(address: string, helper = GROK_HELPER): string {
  return `The cleaning at ${address} is on hold because the cleaner reported an injury. Once everyone's okay, tell ${helper} to restart it.`;
}

export function ownerOptOutHoldNote(address: string, helper = GROK_HELPER): string {
  return `The cleaning at ${address} is on hold because you opted out of texts. Tell ${helper} to restart it.`;
}

export function optedOutCodeLine(): string {
  return "The cleaner opted out, so the door code wasn't sent. Please reach them directly.";
}

export function resumeNote(address: string): string {
  return `The cleaning at ${address} is back on.`;
}

export function hostStopReply(address: string, held: boolean): string {
  return held
    ? `You're opted out of cleaning texts for ${address}, and the cleaning there is on hold. Reply START to get texts again.`
    : `You're opted out of cleaning texts for ${address}. Reply START to get texts again.`;
}

export function hostStartReply(address: string, held: boolean, helper = GROK_HELPER): string {
  return held
    ? `You'll get cleaning texts for ${address} again. The cleaning is still on hold. Tell ${helper} to restart it.`
    : `You'll get cleaning texts for ${address} again.`;
}

export function hostDoneLine(address: string): string {
  return `The cleaner marked the cleaning at ${address} done.`;
}

/** The group invite. The cleaner replies YES to join the group chat. */
export function groupInviteBody(landlordName: string, address: string): string {
  return `${landlordName} wants to set up a group chat with you for cleaner services at ${address}. Reply YES to join, or STOP to opt out.`;
}

/** The one-to-one opt-in text. The person replies YES to get cleaning texts. */
export function schedulerOptInBody(name: string, address: string): string {
  return `Hi, this is ${name}'s cleaning scheduler for ${address}. Reply YES to get cleaning texts, or STOP to opt out.`;
}

/** Names joined as "A", "A and B", or "A, B and C". */
export function nameList(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The first message in the group chat. It names everyone in the group. */
export function groupIntroBody(names: readonly string[], landlordName: string, address: string): string {
  return `Hi ${nameList(names)}! This is the cleaning group for ${address}. I'm ${landlordName}${landlordName.endsWith("s") ? "'" : "'s"} cleaning assistant, and I'll post cleaning times and updates here. Reply STOP anytime to leave.`;
}

/** Lowercases a sentence's first letter, unless the word is "I" or an all-caps word. */
function lowerFirst(sentence: string): string {
  return /^(I\b|[A-Z]{2,})/.test(sentence) ? sentence : sentence.charAt(0).toLowerCase() + sentence.slice(1);
}

/** Where the last sentence of a text that ends with "?" begins. */
function lastSentenceStart(text: string): number {
  const before = text.slice(0, -1);
  let start = 0;
  for (const mark of [". ", "? ", "! "]) {
    const index = before.lastIndexOf(mark);
    if (index >= 0) start = Math.max(start, index + mark.length);
  }
  return start;
}

/**
 * Puts the cleaner's name on the group's ask. A sentence-start "Reply " becomes "{name}, reply ".
 * Otherwise a closing question gets "{name}, " in front of it. The host note stays at the end.
 */
export function namedAsk(name: string, body: string): string {
  const note = hostNoteOf(body);
  const own = body.slice(0, body.length - note.length);
  const reply = /(^|[.?!] )Reply /.exec(own);
  if (reply) {
    const at = reply.index + (reply[1] ?? "").length;
    return `${own.slice(0, at)}${name}, reply ${own.slice(at + "Reply ".length)}${note}`;
  }
  if (own.endsWith("?")) {
    const start = lastSentenceStart(own);
    return `${own.slice(0, start)}${name}, ${lowerFirst(own.slice(start))}${note}`;
  }
  return body;
}

export type CleanerStep =
  | "needs-yes"
  | "waiting-for-guests"
  | "waiting-for-code"
  | "in-progress"
  | "already-done"
  | "on-hold";

export function cleanerNextStep(step: CleanerStep): string {
  switch (step) {
    case "needs-yes":
      return "Reply YES to schedule the cleaning, or STOP to opt out.";
    case "waiting-for-guests":
      return "The door code comes after the guests leave.";
    case "waiting-for-code":
      return "I haven't sent the door code yet. Reply DONE after I do.";
    case "in-progress":
      return "Reply DONE when the cleaning is finished.";
    case "already-done":
      return "This cleaning is already marked done.";
    case "on-hold":
      return "The cleaning is on hold. I'll send an update when it can start again.";
  }
}

export function privateCodeLine(cleanerName: string): string {
  return `${cleanerName} got the door code privately.`;
}

const PRIVATE_GOT = " got the door code privately.";

export function isPrivateCodeLine(body: string): boolean {
  return body.endsWith(PRIVATE_GOT) && body.length > PRIVATE_GOT.length;
}

const GROUP_SEND_TOPICS = new Map<string, string>([
  ["confirm", "checkout time"],
  ["offer", "cleaning offer"],
  ["reminder", "reminder"],
  ["opt-in", "invitation"],
  ["corrected", "time change"],
  ["cancel-update", "cancellation"],
  ["started", "start note"],
  ["done", "done note"],
  ["emergency", "injury alert"],
  ["intro", "intro"],
]);

/** Twilio wouldn't add this phone to the group. Only the last four digits are shown. */
export function groupRefusedLine(refused: { phone: string; code?: number }): string {
  // Twilio allows one group text per line and set of phones. No phone is at fault.
  if (refused.code === 50438) return "This text line already has a group text with the same people, so a second one can't start. Texts for this property go to the cleaner alone.";
  const digits = refused.phone.replace(/\D/g, "").slice(-4);
  const code = refused.code !== undefined ? ` (Twilio error ${refused.code})` : "";
  return `Twilio wouldn't add the number ending in ${digits} to the group text${code}. Check that number with Twilio support, or use another mobile number for that person.`;
}

/** The group couldn't start, and the text reached the cleaner one-to-one instead. */
export function groupFellBackLine(kind: string): string {
  return `The group text couldn't start, so I texted the cleaner the ${GROUP_SEND_TOPICS.get(kind) ?? "text"} directly.`;
}

export function groupUnconfirmedLine(kind: string): string {
  if (kind === "host-message") return "I couldn't send your message to the group.";
  const topic = GROUP_SEND_TOPICS.get(kind);
  if (!topic) return "I couldn't send that to the group.";
  return `I couldn't send the ${topic} to the group.`;
}
