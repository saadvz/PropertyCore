import { featureOn } from "../features/features";
import { propertyFolder, type Property } from "../cleaner-core/hosted/properties";
import type { Tenant } from "../cleaner-core/hosted/registry";
import type { HostedCleaner } from "../cleaner-core/hosted/router";
import { managerDeskFor, type ManagerDesk } from "../manager/desk";
import { handleManagerTool, MANAGER_TOOL_NAMES, MANAGER_TOOLS } from "../manager/tools";
import { tellLockNote, visitCodeDesk, visitCodesAvailable } from "./locks";
import { oversightDeskOf } from "./oversight";
import type { FrontReply } from "./serviceTools";

/**
 * The house manager tools (#240) on the shared service, behind the account's "manager" switch (off by default, /admin).
 * The turnover checks and the standard read and write only the property's manager.json; an urgent visit is an
 * expected visit with the local person's own code, so it also needs expected visits and connected locks on.
 */

export const MANAGER_FRONT_NAMES: ReadonlySet<string> = MANAGER_TOOL_NAMES;

const anyFlowOn = (property: Property) => property.flows.cleaning.on || property.flows.supplies.on || property.flows.fixer.on;

export function listedManagerFront(h: HostedCleaner, tenant: Tenant): Record<string, unknown>[] {
  if (!featureOn(tenant, "manager", h.baseEnv()) || !tenant.properties.some(anyFlowOn)) return [];
  return [...MANAGER_TOOLS];
}

export function managerDeskOf(h: HostedCleaner, tenant: Tenant, property: Property): ManagerDesk {
  const account = () => h.registry.get(tenant.id) ?? tenant;
  return managerDeskFor(propertyFolder(h.dataRoot, tenant.id, property), {
    now: () => h.now(),
    cameras: () => featureOn(account(), "cameras", h.baseEnv()),
    oversight: () => (visitCodesAvailable(h, account()) ? oversightDeskOf(h, account(), property) : undefined),
  });
}

export async function managerCall(h: HostedCleaner, tenant: Tenant, property: Property, name: string, args: Record<string, unknown>): Promise<FrontReply> {
  if (!featureOn(tenant, "manager", h.baseEnv())) return { text: "The house manager tools aren't available yet.", isError: true };
  if (!anyFlowOn(property)) return { text: `Nothing runs at ${property.label} yet.`, isError: true };
  const reply = handleManagerTool(managerDeskOf(h, tenant, property), name, args) ?? { text: "The house manager tools couldn't answer that.", isError: true };
  // An urgent visit's code goes on the lock now, not on the next tick: someone is on their way.
  if (name === "urgent_visit" && !reply.isError && reply.structured?.saved === true) {
    try {
      for (const note of await visitCodeDesk(h, tenant, property).sync()) await tellLockNote(h, { tenant, property }, note);
    } catch {
      h.log(`The urgent visit's code for ${tenant.id}/${property.id} goes on the next lock round.`);
    }
  }
  return reply;
}
