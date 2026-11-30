import type { ManagerDesk, ManagerReply } from "./desk";

/** The house manager tools (#240), as tools/list shows them. Each one takes `property` on the shared service. */

const DATE = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };

const CHECKS = {
  name: "turnover_checks",
  title: "Turnover checks",
  description:
    "Each turnover cleaning at the property checked against the host's turnover standard (turnover_standard), from the visit records and the lock: who came in by name on their own code, each person's time on site, and each rule met or missed. A turnover closes on the crew's exit after DONE: a lock from outside. Open ones are still going. The last quarter (91 days to today) unless from and to are given. Read only: nothing is sent to anyone. Tell the host about missed turnovers in plain words, never with a code.",
  inputSchema: { type: "object", properties: { from: { ...DATE, description: "First day, YYYY-MM-DD." }, to: { ...DATE, description: "Last day, YYYY-MM-DD. Default today." } }, additionalProperties: false },
};

const STANDARD = {
  name: "turnover_standard",
  title: "Turnover standard",
  description:
    "The standard every turnover is checked against. With no arguments: the standard in use, and whether it's the made-up one standing in until the host gives theirs. With standard: the fields the host wants changed (from their management agreement), read back with a confirmation code; call again with the same standard and the code only after the host's yes. Every past turnover is checked again against the saved standard.",
  inputSchema: {
    type: "object",
    properties: {
      standard: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1, maxLength: 80, description: "What the host calls it, like their agreement's name." },
          arriveWithinMinutes: { type: "integer", minimum: 0, maximum: 240, description: "In the house no later than this after the cleaning's start." },
          minMinutesOnSite: { type: "integer", minimum: 0, maximum: 720 },
          minPhotos: { type: "integer", minimum: 0, maximum: 50, description: "Photos with DONE. 0: DONE alone." },
          outBeforeCheckInMinutes: { type: "integer", minimum: 0, maximum: 240 },
          namedEntries: { type: "boolean", description: "Every entry on a crew member's own code." },
          lockedAtExit: { type: "boolean", description: "Locked from outside after DONE." },
        },
        additionalProperties: false,
      },
      confirmation: { type: "string", description: "The confirmation code from the first call, only after the host's yes." },
    },
    additionalProperties: false,
  },
};

const URGENT = {
  name: "urgent_visit",
  title: "Send someone local in",
  description:
    "When the house is empty and something needs a person there now (a sensor alert says it's too cold, a noise alert), the local person the host names gets their own door code from now for the next hours (2 by default), and the visit is checked and logged like any expected visit. The host must name them and give their mobile. The first call returns a question and a confirmation code; ask the host and call again with the same details and the code only after their yes. If they take texts from this line, the code goes to them by text; otherwise the host gets a private page with it (visit_code_link) to read to them. Never during a guest's stay. Never returns a code.",
  inputSchema: {
    type: "object",
    properties: {
      who: { type: "string", minLength: 1, maxLength: 60, description: "The person's name." },
      phone: { type: "string", maxLength: 30, description: "Their mobile, with country code. Never the host's own." },
      hours: { type: "integer", minimum: 1, maximum: 6, description: "How long their code works from now. Default 2." },
      reason: { type: "string", maxLength: 120, description: "Why, in a few words, like Hall thermostat too cold." },
      confirmation: { type: "string", description: "The confirmation code from the first call, only after the host's yes." },
    },
    required: ["who", "phone"],
    additionalProperties: false,
  },
};

const URGENT_LIST = {
  name: "list_urgent_visits",
  title: "Urgent visits",
  description: "Each urgent visit to the empty house with who went in, when, and their time on site from the lock. Read only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

export const MANAGER_TOOLS: readonly Record<string, unknown>[] = [CHECKS, STANDARD, URGENT, URGENT_LIST];
export const MANAGER_TOOL_NAMES: ReadonlySet<string> = new Set(MANAGER_TOOLS.map((tool) => tool.name as string));

/** Answers one house manager tool. Undefined when the name isn't one of them. */
export function handleManagerTool(desk: ManagerDesk, name: string, args: unknown): ManagerReply | undefined {
  if (!MANAGER_TOOL_NAMES.has(name)) return undefined;
  const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  if (name === "turnover_checks") return desk.turnoverChecks({ from: input.from, to: input.to });
  if (name === "turnover_standard") return desk.turnoverStandard({ standard: input.standard, confirmation: input.confirmation });
  if (name === "urgent_visit") return desk.urgentVisit({ who: input.who, phone: input.phone, hours: input.hours, reason: input.reason, confirmation: input.confirmation });
  return desk.urgentVisits();
}
