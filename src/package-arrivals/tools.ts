import type { PackageDesk, PackageReply } from "./desk";
import { MAX_BRING_IN_HOURS } from "./desk";
import { CARRIER_NAMES, CARRIER_SENDERS } from "./carrierEmail";

/** Package arrivals' tools (#241), as tools/list shows them. Each one takes `property` on the shared service. */

const ORDER_ID = { type: "string", maxLength: 40, description: "The delivery's orderId from check_packages: a Supply Core order's id, or a carrier package's, like ups:1Z999AA10123456784." };
const TIME = { type: "string", maxLength: 40, description: "An ISO time, like 2026-11-17T15:00:00Z." };
const PHONE = { type: "string", pattern: "^\\+\\d{8,15}$", description: "The person's phone as saved for this property, like +15555550111." };

const CHECK = {
  name: "check_packages",
  title: "Package arrivals: what's expected",
  description:
    "Every Supply Core order expected at the property and where it stands: expected (not due yet), notSeen (expected and nothing confirmed the drop by 9 PM local on its day; tell the host once), waiting (already told), toBringIn (at the door, no one set to bring it in), visits (who's bringing each in and by when, with a problem when that person can't any more), bringInLate (not marked inside by its deadline; tell the host once), and defaultPerson (the host's saved default, with a problem when they can't be used). Run it after check_supplies in the Supply Core Check routine, and whenever the host asks about a delivery. Follow its ask and next. It texts nobody.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const SEEN = {
  name: "mark_package_seen",
  title: "A package is at the door",
  description:
    "Records that a package was dropped at the door, with when and how it was confirmed: tracking (the carrier says delivered), host (the host saw it or was told), or camera. A camera sighting replaces any other; otherwise the earliest is kept. Also call mark_delivered for the order if you haven't. When the host saved a default bring-in person, their visit is planned at once.",
  inputSchema: { type: "object", properties: { orderId: ORDER_ID, how: { type: "string", enum: ["tracking", "host", "camera"] }, at: { ...TIME, description: "When it was dropped. Leave out for now." } }, required: ["orderId", "how"], additionalProperties: false },
};

const PLAN = {
  name: "plan_bring_in",
  title: "Who brings a package in",
  description:
    "The bring-it-in visit for one delivery: the person the host picked, who must be saved for this property as the cleaner, a co-host or an assistant, and have said YES. Leave person out to use the host's saved default. The deadline is the drop plus the host's hours. Follow the reply's next: without connected locks, Property Core doesn't text the person, so tell the host who and by when, and they let the person know; on connected locks, the person gets their own bring-in code (see code).",
  inputSchema: { type: "object", properties: { orderId: ORDER_ID, person: PHONE }, required: ["orderId"], additionalProperties: false },
};

const INSIDE = {
  name: "mark_brought_in",
  title: "A package is inside",
  description:
    "Records that the package is inside, with when, and when the person started if they said, so the hours log has the time it took. Pass only times the host or the person gave. A short note is fine, with no codes or long numbers in it. A package already marked inside is refused unless the host is correcting it: then pass replace: true.",
  inputSchema: {
    type: "object",
    properties: { orderId: ORDER_ID, at: { ...TIME, description: "When it was inside. Leave out for now." }, startedAt: { ...TIME, description: "When the person started bringing it in." }, note: { type: "string", maxLength: 200 }, replace: { type: "boolean", description: "True only when the host is correcting a package already marked inside." } },
    required: ["orderId"],
    additionalProperties: false,
  },
};

const SETTINGS = {
  name: "save_package_settings",
  title: "Package arrivals settings",
  description: `Saves, only as the host says: bringInHours (how many hours a package may sit at the door before it should be inside, 1 to ${MAX_BRING_IN_HOURS}) and person (the default bring-in person's phone, saved for this property and opted in; null clears it).`,
  inputSchema: { type: "object", properties: { bringInHours: { type: "integer", minimum: 1, maximum: MAX_BRING_IN_HOURS }, person: { ...PHONE, type: ["string", "null"] } }, additionalProperties: false },
};

const APPROVE = {
  name: "approve_bring_in_code",
  title: "OK the bring-in code",
  description:
    "On connected locks with bring-in codes on ask: the host's OK to text the person bringing a package in their own door code, which works only for the bring-in window. Two calls: the first returns a question for the host and a confirmation; call again with that confirmation only after the host says yes. It never returns a code; you never see or pass one.",
  inputSchema: { type: "object", properties: { orderId: ORDER_ID, confirmation: { type: "string", maxLength: 20 } }, required: ["orderId"], additionalProperties: false },
};

const SENDERS = Object.entries(CARRIER_SENDERS)
  .map(([address, carrier]) => `${address} (${CARRIER_NAMES[carrier]})`)
  .join(", ");

const CARRIER = {
  name: "read_carrier_email",
  title: "Read a carrier's package email",
  description:
    `Reads one shipping or delivery email from a carrier that you fetched from the host's connected email, so the package is an expected delivery here: shipped, out for delivery, delivered, a missed delivery or a return. Look only for emails from exactly these senders: ${SENDERS}. Pass each one exactly as received, with its Message-ID, its received time and, when your mail connector shows it, its Authentication-Results header as email.authentication. Never pass a forwarded copy. A package going to another address, like the host's home, is refused and nothing is stored. When the email doesn't show this property's street or ZIP, the reply asks the host: pass thisProperty: true only after the host said the package is for this property. A delivered email marks the drop seen by tracking. Follow the reply's tell and next. It texts nobody.`,
  inputSchema: {
    type: "object",
    properties: {
      email: {
        type: "object",
        properties: {
          from: { type: "string", maxLength: 500 },
          subject: { type: "string", maxLength: 1000 },
          body: { type: "string", maxLength: 50_000, description: "The plain-text body." },
          messageId: { type: "string", maxLength: 500 },
          receivedAt: { type: "string", maxLength: 40, description: "When it arrived, as an ISO time." },
          authentication: { type: "string", maxLength: 4000, description: "The topmost Authentication-Results header, when your mail connector shows it." },
        },
        required: ["from", "subject", "body"],
        additionalProperties: false,
      },
      thisProperty: { type: "boolean", description: "True only after the host said this package is for this property." },
    },
    required: ["email"],
    additionalProperties: false,
  },
};

export const PACKAGE_TOOLS: readonly Record<string, unknown>[] = [CHECK, SEEN, PLAN, INSIDE, SETTINGS];
/** Listed only where connected locks are available on the service (#241). */
export const BRING_IN_CODE_TOOLS: readonly Record<string, unknown>[] = [APPROVE];
/** Listed only where the account's Carrier emails switch is on too (#241). */
export const CARRIER_EMAIL_TOOLS: readonly Record<string, unknown>[] = [CARRIER];
export const PACKAGE_TOOL_NAMES: ReadonlySet<string> = new Set([...PACKAGE_TOOLS, ...BRING_IN_CODE_TOOLS, ...CARRIER_EMAIL_TOOLS].map((tool) => tool.name as string));

const KEYS: Record<string, readonly string[]> = {
  check_packages: [],
  mark_package_seen: ["orderId", "how", "at"],
  plan_bring_in: ["orderId", "person"],
  mark_brought_in: ["orderId", "at", "startedAt", "note", "replace"],
  save_package_settings: ["bringInHours", "person"],
  approve_bring_in_code: ["orderId", "confirmation"],
  read_carrier_email: ["email", "thisProperty"],
};

/** Answers one package arrivals tool. Undefined when the name isn't one of them. */
export function handlePackageTool(desk: PackageDesk, name: string, args: unknown): PackageReply | undefined {
  if (!PACKAGE_TOOL_NAMES.has(name)) return undefined;
  const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const unknown = Object.keys(input).filter((key) => !KEYS[name]!.includes(key));
  if (unknown.length > 0) return { text: `${name} doesn't take ${unknown.join(", ")}.`, isError: true };
  if (name === "check_packages") return desk.check();
  if (name === "mark_package_seen") return desk.markSeen(input);
  if (name === "plan_bring_in") return desk.planBringIn(input);
  if (name === "mark_brought_in") return desk.markBroughtIn(input);
  if (name === "approve_bring_in_code") return desk.approveCode(input);
  if (name === "read_carrier_email") return desk.readCarrierEmail(input);
  return desk.saveSettings(input);
}
