import { featureOn } from "../features/features";
import { liveDeskFor } from "../cleaner-core/liveDesk";
import { sendLiveSms } from "../cleaner-core/liveSms";
import { propertyFolder, type Property } from "../cleaner-core/hosted/properties";
import type { Tenant } from "../cleaner-core/hosted/registry";
import { propertyContext, type HostedCleaner } from "../cleaner-core/hosted/router";
import { hubFor } from "../hub/hub";
import { lockAdapter } from "../locks/registry";
import { packageDeskFor } from "../package-arrivals/desk";
import { addressMatch, readCarrierEmail } from "../package-arrivals/carrierEmail";
import { noticeId, readPackages } from "../package-arrivals/store";
import { BRING_IN_CODE_TOOLS, CARRIER_EMAIL_TOOLS, handlePackageTool, PACKAGE_TOOL_NAMES, PACKAGE_TOOLS } from "../package-arrivals/tools";
import { clockTells } from "./hostAlerts";
import type { FrontReply } from "./serviceTools";

/**
 * Package arrivals (#241) on the shared service, behind the account's "packages" switch, answered in this process, for a
 * property that runs Supply Core. It writes the property's packages.json. Only on a property on connected locks
 * (the account's "locks" switch) does it do more: after each call it syncs the bring-in codes and texts a person their own code
 * once, under the host's choice; the reply's lockNotes are for the host and never hold a code.
 */

export const PACKAGE_FRONT_NAMES: ReadonlySet<string> = PACKAGE_TOOL_NAMES;

/** The package tools as tools/list shows them: while the account's switch is on and any property runs Supply Core. */
export function listedPackageFront(h: HostedCleaner, tenant: Tenant): Record<string, unknown>[] {
  const env = h.baseEnv();
  if (!featureOn(tenant, "packages", env) || !tenant.properties.some((property) => property.flows.supplies.on)) return [];
  return [...PACKAGE_TOOLS, ...(featureOn(tenant, "locks", env) && lockAdapter() ? BRING_IN_CODE_TOOLS : []), ...(featureOn(tenant, "carrier-emails", env) ? CARRIER_EMAIL_TOOLS : [])];
}

/** Answers one package tool for the property it names. */
export async function packageCall(h: HostedCleaner, tenant: Tenant, property: Property, name: string, args: Record<string, unknown>): Promise<FrontReply> {
  if (!featureOn(tenant, "packages", h.baseEnv())) return { text: "Package arrivals isn't available yet.", isError: true };
  if (!property.flows.supplies.on) return { text: `Supply Core doesn't run at ${property.label}, so it has no expected packages.`, isError: true };
  if (name === "read_carrier_email" && !featureOn(tenant, "carrier-emails", h.baseEnv())) return { text: "Reading carrier emails isn't available yet.", isError: true };
  const fresh = () => {
    const account = h.registry.get(tenant.id) ?? tenant;
    return { account, property: account.properties.find((item) => item.id === property.id) ?? property };
  };
  const ctx = () => propertyContext(h, fresh().account, fresh().property);
  const desk = packageDeskFor(propertyFolder(h.dataRoot, tenant.id, property), {
    now: () => h.now(),
    door: () => (featureOn(fresh().account, "locks", h.baseEnv()) ? hubFor(ctx().root, { now: () => h.now() }).doorAccess(() => ctx().env()) : undefined),
    // Texts go only where Cleaner Core says texts can go out from this property (the host's phone confirmed).
    textsAllowed: async () => {
      const now = fresh();
      if (!now.property.flows.cleaning.on) return false;
      const c = propertyContext(h, now.account, now.property);
      return (await liveDeskFor(c.root, c.env, () => h.now()).textsAllowed()) === true;
    },
    // The body is never logged or kept: sendLiveSms hands it to Twilio and keeps only the message id.
    send: async (to, body) => (await sendLiveSms(ctx().env(), { to, body })) !== undefined,
    // The host-alert clock (#250) tells the host about packages not seen where Cleaner Core or Fixer Core runs, and
    // anywhere Supply Core runs once a bot reads them with check_alerts.
    alertsByClock: () => clockTells(h, fresh().account, fresh().property, "packages"),
  });
  const reply = handlePackageTool(desk, name, args);
  if (!reply) return { text: "Package arrivals couldn't answer that.", isError: true };
  if (reply.isError) return reply;
  const { notes } = await desk.syncCodes();
  if (notes.length === 0) return reply;
  const structured = { ...(reply.structured ?? {}), lockNotes: notes, lockNext: "Tell the host each of lockNotes once." };
  return { text: JSON.stringify(structured), structured, isError: false };
}

/**
 * On an account with several properties, a carrier email the agent passes without naming a property goes to the one
 * property running Supply Core that already has this package, else the one whose street or ZIP the email shows.
 * None, or more than one, and nothing is stored: the host names the property. Each property's desk still checks the
 * sender and the address itself.
 */
export function carrierEmailProperty(h: HostedCleaner, tenant: Tenant, args: unknown): { property: Property } | { refusal: string } {
  const candidates = tenant.properties.filter((property) => property.flows.supplies.on);
  const which = `Which property is this carrier email for? Ask the host, then pass property as one of: ${candidates.map((p) => `${p.id} (${p.label})`).join(", ")}.`;
  const email = (args && typeof args === "object" ? (args as { email?: unknown }).email : undefined) as { from?: unknown; subject?: unknown; body?: unknown } | undefined;
  if (!email || typeof email.from !== "string" || typeof email.subject !== "string" || typeof email.body !== "string") return { refusal: "Pass the email as from, subject and body (plain text), exactly as received." };
  const read = readCarrierEmail({ from: email.from, subject: email.subject, body: email.body }, h.now().toISOString().slice(0, 10));
  // A refusal (not a carrier, forwarded) is the desk's to say; any property's desk says the same.
  if (!read.ok) return candidates.length ? { property: candidates[0]! } : { refusal: which };
  const id = noticeId(read.notice.carrier, read.notice.tracking);
  const folder = (property: Property) => propertyFolder(h.dataRoot, tenant.id, property);
  const known = candidates.filter((property) => {
    try {
      return Boolean(readPackages(folder(property)).notices?.[id]);
    } catch {
      return false;
    }
  });
  if (known.length === 1) return { property: known[0]! };
  const matched = candidates.filter((property) => addressMatch(read.notice.shipTo, hubFor(folder(property), { now: () => h.now() }).property().address) === "match");
  return matched.length === 1 ? { property: matched[0]! } : { refusal: which };
}
