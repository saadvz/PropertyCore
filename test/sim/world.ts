import { randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { fakeCounter, type Counter } from "../../src/cameras/counter";
import { setCleanerPhotoFetch } from "../../src/cleaner-core/photos";
import { fakeCameraProvider, FAKE_CLIENT_ID, type FakeCameraProvider } from "../../src/cameras/fake";
import { CameraProviderError } from "../../src/cameras/adapter";
import { propertyFolder, type FlowName, type Property } from "../../src/cleaner-core/hosted/properties";
import { tenantFolder, type Tenant } from "../../src/cleaner-core/hosted/registry";
import { propertyContext } from "../../src/cleaner-core/hosted/router";
import { setCleanerCalendarFetch } from "../../src/cleaner-core/liveDesk";
import { setCleanerGroupFetch } from "../../src/cleaner-core/liveSms";
import type { Feature } from "../../src/features/features";
import { resetFixerDesks } from "../../src/fixer-core/desk";
import { setCameraProviderForTests } from "../../src/hosted/cameras";
import { hostedClockRound } from "../../src/hosted/clockRound";
import { resetHostAlertClock } from "../../src/hosted/hostAlerts";
import { LOCK_WEBHOOK_PATH, resetLockDesks } from "../../src/hosted/locks";
import { hubFor, resetHubs } from "../../src/hub/hub";
import { resetPeople } from "../../src/hub/people";
import type { CodeWindow, LockDevice } from "../../src/locks/adapter";
import { FakeLockAdapter } from "../../src/locks/fake";
import { setLockAdapter } from "../../src/locks/registry";
import type { ReleaseMode } from "../../src/locks/settings";
import { resetVisitLogCache } from "../../src/visits/store";
import { closeHostedApps } from "../cleanerOauthHarness";
import { fakeConversations } from "../fakeConversations";
import { credentialsFor, switchOn } from "../featureEnv";
import { multiTenantApp, type MultiTenantApp } from "../multiTenantHarness";
import { DAY, HOUR, instant, MINUTE, SteppedClock } from "./clock";
import { calendarText, type SimStay } from "./calendar";
import { assertNetworkBlocked, assertNotHosted, assertTempFolder, assertTestPhone, redactor, SimSafetyError } from "./safety";

/**
 * A simulated Property Core service for checks that span days or weeks (saadvz/PropertyCore#236).
 *
 * It is the real shared service, started on this computer in a temporary folder, with one difference: its clock is
 * a made-up one that the scenario steps. At every step the simulator runs `hostedClockRound`, the same clock round
 * the service's timer runs, so offers, codes, the night's check and missed-visit news happen when the real code says
 * they are due. Everything outside the service is a fake: texts go to an in-memory list (555 numbers only), the
 * lock partner is `FakeLockAdapter`, the camera provider is the fake Ring, the booking calendar is a made-up one the
 * scenario can change mid-run, and the host's Alerts routine is a recorded stub. Nothing here can reach the hosted
 * service, a real phone, a real lock or a real camera. See test/sim/README.md.
 *
 * What it does not simulate: the host's agent. A scenario plays the host's and the agent's side by calling the
 * tools itself, so it proves what the service does with those calls, not what a bot would decide to call.
 */

export const PATH = "/mcp";
/** The account's texting line. A 555 test number. */
export const SIM_LINE = "+15555550150";
export const SIM_ZONE = "America/New_York";
/** The host's Alerts routine in a simulation: a made-up address. Wake-ups to it are recorded, never sent. */
export const SIM_ROUTINE = { url: "https://routine.example/simulated-alerts", token: "k-simulated-routine-key" };

export type TimelineKind = "step" | "note" | "text-out" | "text-in" | "tool" | "host-news" | "lock-code" | "door" | "camera" | "wake" | "calendar" | "log";

export interface TimelineEntry {
  at: string;
  kind: TimelineKind;
  text: string;
}

export interface SimOptions {
  /** When the simulation begins, as an ISO time. */
  start: string;
  /** The account's switches, as /admin would set them. */
  features?: Feature[];
  /** Extra made-up settings for the simulated service. */
  env?: NodeJS.ProcessEnv;
  label?: string;
}

export interface ToolReply {
  isError: boolean;
  text: string;
  structured: Record<string, unknown> | undefined;
}

interface Planned {
  at: number;
  seq: number;
  name: string;
  run: () => Promise<unknown> | unknown;
}

export interface RunOptions {
  /** How far apart the clock rounds are, in simulated minutes. The service's own timer runs every 15 seconds; a scenario picks a step smaller than the shortest timing it checks. Default 15. */
  stepMinutes?: number | ((now: Date) => number);
  /**
   * How the host's agent is played. "wake+hourly" (the default) is the two routines a host's Grok chat has: the
   * Check routine calls check_now every hour, and the Alerts routine calls it when the service wakes it. "wake"
   * leaves the hourly check out, and "off" leaves the agent out: nothing reads the host's news.
   */
  agent?: "wake+hourly" | "wake" | "off";
  /** Runs after each step's clock round and the agent's check. */
  each?: (now: Date) => Promise<void> | void;
}

/** One thing the host's agent was told to pass on to the host. */
export interface HostNews {
  at: string;
  property: string;
  text: string;
}

/** A code as the fake lock holds it. */
export interface LiveCode {
  codeId: string;
  code: string;
  name: string;
  window: CodeWindow;
  backup: boolean;
}

export type KeypadResult = { opened: true; codeName: string } | { opened: false; why: "no-such-code" | "outside-window" | "offline" };

const WHY_SHUT = { "no-such-code": "the lock holds no such code", "outside-window": "outside the code's hours", offline: "the lock is offline" } as const;

export async function simWorld(options: SimOptions) {
  // Safety first: nothing is started until these pass.
  assertNotHosted();
  await assertNetworkBlocked();

  const features = options.features ?? [];
  const timeline: TimelineEntry[] = [];
  // The wall clock follows the simulated one, so code that reads the time on its own agrees with the service's clock.
  vi.useFakeTimers({ toFake: ["Date"] });
  const clock = new SteppedClock(options.start, (now) => vi.setSystemTime(now));
  const record = (kind: TimelineKind, text: string) => void timeline.push({ at: clock.iso(), kind, text });

  // Sign-ins don't age with the simulated weeks: the chat's connection isn't what is being simulated. Its tokens are
  // stamped at one fixed time well after any simulation ends, so neither the service nor the MCP library's own
  // check (which reads the wall clock) ever finds one expired.
  const signInAt = instant(options.start) + 3650 * DAY;
  const m: MultiTenantApp = await multiTenantApp({
    now: clock.now,
    authNow: () => signInAt,
    // The service's own timer stays out of the way: only the simulator's steps run a clock round.
    alertRetryMs: 20 * DAY,
    env: {
      SUPPLY_CORE: "1",
      ...credentialsFor(features),
      ...(features.includes("cameras") ? { CAMERA_TOKEN_KEY: randomBytes(32).toString("base64") } : {}),
      ...options.env,
    },
  });
  assertTempFolder(m.app.root);

  // Texts: the fake Twilio from the harness, wrapped so a number that isn't a 555 test number stops the run.
  const codeValues = new Set<string>();
  const redact = redactor(() => codeValues);
  const sendSms = m.sms.sendSms.bind(m.sms);
  const responders: { phone: string; pattern: RegExp; name: string; afterMinutes: number; reply: string | ((body: string) => unknown) }[] = [];
  m.sms.sendSms = async (input) => {
    assertTestPhone(input.to, "A text's recipient");
    record("text-out", `To ${input.to}: ${input.body}`);
    // A played person answers some time later, on the simulated clock.
    for (const person of responders) {
      if (person.phone !== input.to || !person.pattern.test(input.body)) continue;
      at(new Date(clock.now().getTime() + person.afterMinutes * MINUTE), person.name, () => (typeof person.reply === "string" ? textFrom(person.phone, person.reply) : person.reply(input.body)));
    }
    return sendSms(input);
  };
  // Photos in a text: the download from the texting partner is a stub that answers a tiny made-up picture.
  const picture = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]), Buffer.from([0xff, 0xd9])]);
  setCleanerPhotoFetch(async () => new Response(picture, { status: 200, headers: { "content-type": "image/jpeg" } }));
  const groups = fakeConversations();
  setCleanerGroupFetch(groups.impl);

  // Locks: the in-memory partner. Every code value it is handed is remembered only so reports can hide it.
  const lockPartner = new FakeLockAdapter();
  const createCode = lockPartner.createCode.bind(lockPartner);
  lockPartner.createCode = async (input) => {
    codeValues.add(input.code);
    return createCode(input);
  };
  const backupCode = lockPartner.backupCode.bind(lockPartner);
  lockPartner.backupCode = async (input) => {
    const made = await backupCode(input);
    if (made) codeValues.add(made.code);
    return made;
  };
  setLockAdapter(lockPartner);

  // Cameras: the fake Ring, and a counter that answers what the scenario said each event shows.
  const cameraPartner: FakeCameraProvider = fakeCameraProvider({ name: "ring", now: clock.now });
  const shown = new Map<string, { people: number; vehicles: number; animals: number } | "no-recording">();
  const stillKey = (deviceId: string, at: string) => `${deviceId}|${new Date(at).toISOString()}`;
  cameraPartner.snapshot = async (_account, deviceId, at) => {
    cameraPartner.calls.push({ call: "snapshot", deviceId });
    if (cameraPartner.offline.has(deviceId)) throw new CameraProviderError("The camera is offline.", "offline");
    const what = shown.get(stillKey(deviceId, at));
    // Ring lists some motion events it kept no video for (#239, 29 Nov): the still can't be fetched, however often it's asked.
    if (what === "no-recording") throw new CameraProviderError("Ring has no recording for that time.", "failed");
    return new TextEncoder().encode(JSON.stringify(what ?? { people: 0, vehicles: 0, animals: 0 }));
  };
  const counter: Counter & { seen: number } = fakeCounter(() => ({ people: 0, vehicles: 0, animals: 0 }), "sim-counter-v1");
  counter.count = async (image) => {
    counter.seen += 1;
    return JSON.parse(new TextDecoder().decode(image)) as { people: number; vehicles: number; animals: number };
  };
  if (features.includes("cameras")) setCameraProviderForTests(cameraPartner, counter);

  // The booking calendar: made up, and the scenario's to change at any simulated time.
  const calendars = new Map<string, SimStay[]>();
  setCleanerCalendarFetch(async (url) => {
    const stays = calendars.get(url);
    return { status: stays ? 200 : 404, url, text: async () => (stays ? calendarText(stays) : "") };
  });

  // One account, connected as the host's Grok chat on the shared address.
  assertTestPhone(SIM_LINE, "The account's line");
  const accountId = m.registry.create({ label: options.label ?? "Simulated Stays", twilioNumber: SIM_LINE }).tenant.id;
  if (features.length > 0) switchOn(m.registry, accountId, ...features);
  const token = await m.joinAt(accountId, "grok", PATH);
  const account = (): Tenant => m.registry.get(accountId)!;
  const accountRoot = () => tenantFolder(m.app.root, accountId);

  /** One tool call, as the host's chat would make it. The reply is returned whether or not it's an error. */
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolReply> => {
    const reply = await m.toolAt(PATH, token, name, args);
    return { isError: reply.isError, text: reply.text, structured: reply.structured };
  };

  /** A tool call that must succeed. */
  const tool = async (name: string, args: Record<string, unknown> = {}): Promise<ToolReply> => {
    const reply = await call(name, args);
    if (reply.isError) throw new Error(`${name} at ${clock.iso()}: ${redact(reply.text)}`);
    return reply;
  };

  /** A tool that asks for the host's yes first: the first call gets the question and its code, the second passes the code back. */
  const approved = async (name: string, args: Record<string, unknown> = {}): Promise<ToolReply> => {
    const first = await tool(name, args);
    const asked = first.structured?.confirmation as { code?: string; question?: string } | string | undefined;
    const confirmation = typeof asked === "string" ? asked : asked?.code;
    if (!confirmation) return first;
    const question = (typeof asked === "object" && asked.question) || (typeof first.structured?.question === "string" ? first.structured.question : name);
    record("tool", redact(question));
    return tool(name, { ...args, confirmation });
  };

  // What the fake lock held after the last look, to write code changes into the timeline.
  const lockDoors = new Map<string, { device: LockDevice; propertyId: string; timeZone: string }>();
  /** A code's window in the property's own time, like "Mon, Dec 7, 8:00 AM to 5:00 PM". */
  const span = (window: CodeWindow, timeZone: string): string => {
    const day = (at: string) => new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric" }).format(new Date(at));
    const time = (at: string) => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(at));
    return day(window.from) === day(window.until) ? `${day(window.from)}, ${time(window.from)} to ${time(window.until)}` : `${day(window.from)}, ${time(window.from)} to ${day(window.until)}, ${time(window.until)}`;
  };
  let lockSeen = new Map<string, string>();
  const liveCodes = (deviceId: string): LiveCode[] => lockPartner.liveCodes(deviceId).map(({ codeId, code, name, window, backup }) => ({ codeId, code, name, window, backup }));
  const noteLockChanges = () => {
    const next = new Map<string, string>();
    for (const [deviceId, door] of lockDoors) {
      for (const code of liveCodes(deviceId)) {
        const key = `${deviceId}|${code.codeId}`;
        const sig = `${code.window.from} to ${code.window.until}`;
        next.set(key, sig);
        const before = lockSeen.get(key);
        if (before === undefined) record("lock-code", `${door.device.name}: a code named "${code.name}" is on the lock, good ${span(code.window, door.timeZone)}.`);
        else if (before !== sig) record("lock-code", `${door.device.name}: the code named "${code.name}" moved to ${span(code.window, door.timeZone)}.`);
      }
    }
    for (const key of lockSeen.keys()) if (!next.has(key)) record("lock-code", `${lockDoors.get(key.split("|")[0]!)?.device.name ?? "A door"}: a code came off the lock.`);
    lockSeen = next;
  };

  let wakesSeen = 0;
  // The sign-in's own log lines aren't part of the simulated period.
  let logsSeen = m.app.logs.length;
  const noteOutside = () => {
    noteLockChanges();
    for (let i = wakesSeen; i < m.wakes.length; i += 1) record("wake", "The service woke the host's Alerts routine.");
    wakesSeen = m.wakes.length;
    for (const line of m.app.logs.slice(logsSeen)) record("log", line);
    logsSeen = m.app.logs.length;
  };

  /** One clock round at the current simulated time: exactly what the service's timer runs. */
  const round = async () => {
    await hostedClockRound(m.hosted());
    noteOutside();
  };

  // The host's agent, played: it reads the host's news the way the two routines do, and the news goes in the timeline.
  const hostNews: HostNews[] = [];
  const hostAnswers: { pattern: RegExp; name: string; afterMinutes: number; run: (text: string, propertyId: string) => unknown }[] = [];
  const properties: { id: string; label: string }[] = [];
  let agentWakes = 0;
  let agentHour = Math.floor(clock.now().getTime() / HOUR);
  const tell = (property: { id: string; label: string }, texts: unknown) => {
    for (const text of Array.isArray(texts) ? texts : []) {
      const line = typeof text === "string" ? text : typeof (text as { text?: unknown })?.text === "string" ? (text as { text: string }).text : undefined;
      if (!line || hostNews.some((news) => news.at === clock.iso() && news.property === property.id && news.text === line)) continue;
      hostNews.push({ at: clock.iso(), property: property.id, text: line });
      record("host-news", `${property.label}: ${line}`);
      // The played host answers some time later, through their agent.
      for (const host of hostAnswers) {
        if (host.pattern.test(line)) at(new Date(clock.now().getTime() + host.afterMinutes * MINUTE), host.name, () => host.run(line, property.id));
      }
    }
  };
  /** One check by the host's agent: check_now where Cleaner Core runs, check_fixes where Fixer Core runs. */
  const agentCheck = async (): Promise<void> => {
    for (const property of properties) {
      const flows = account().properties.find((item) => item.id === property.id)?.flows;
      if (flows?.cleaning.on) tell(property, (await call("check_now", { property: property.id })).structured?.alerts);
      if (flows?.fixer.on) tell(property, (await call("check_fixes", { property: property.id })).structured?.news);
    }
  };
  const playAgent = async (mode: NonNullable<RunOptions["agent"]>): Promise<void> => {
    if (mode === "off") return;
    const hour = Math.floor(clock.now().getTime() / HOUR);
    const woken = m.wakes.length > agentWakes;
    const hourly = mode === "wake+hourly" && hour > agentHour;
    agentWakes = m.wakes.length;
    agentHour = hour;
    if (woken || hourly) await agentCheck();
    // A check can queue its own wake-up; that one isn't a reason to check again.
    agentWakes = m.wakes.length;
  };

  const planned: Planned[] = [];
  let seq = 0;

  /** Plans something that happens at a simulated time: a text from the cleaner, a keypad press, a booking that lands. A clock round follows it, as the next timer tick would. */
  const at = (when: string | Date, name: string, run: () => Promise<unknown> | unknown): void => {
    const time = instant(when);
    if (time < clock.now().getTime()) throw new Error(`"${name}" is planned for ${new Date(time).toISOString()}, before the simulated time ${clock.iso()}.`);
    planned.push({ at: time, seq: seq++, name, run });
  };

  /**
   * A played person: whenever a text matching `pattern` goes to `phone`, they answer `afterMinutes` later, with a
   * reply text or with whatever `reply` does (a keypad press, a text, both). `name` is the timeline's line for it.
   */
  const whenTexted = (phone: string, pattern: RegExp, reply: string | ((body: string) => unknown), options: { afterMinutes?: number; name?: string } = {}): void => {
    assertTestPhone(phone, "A played person's phone");
    responders.push({ phone, pattern, reply, afterMinutes: options.afterMinutes ?? 10, name: options.name ?? "" });
  };

  /**
   * The played host: whenever their agent tells them something matching `pattern`, they answer `afterMinutes` later
   * by having the agent do `run` (a tool call, usually). `name` is the timeline's line for it.
   */
  const whenHostTold = (pattern: RegExp, run: (text: string, propertyId: string) => unknown, options: { afterMinutes?: number; name?: string } = {}): void => {
    hostAnswers.push({ pattern, run, afterMinutes: options.afterMinutes ?? 10, name: options.name ?? "" });
  };

  /** Plans a look at the simulated world at a time: it runs like an event, and leaves no line in the timeline. */
  const lookAt = (when: string | Date, run: () => Promise<unknown> | unknown): void => at(when, "", run);

  /**
   * Steps the clock to `until`. Each planned event runs at its own time, in order, followed by a clock round; each
   * step on the grid runs a clock round and then `each`. Returns how many clock rounds ran.
   */
  const runUntil = async (until: string | Date, run: RunOptions = {}): Promise<number> => {
    const end = instant(until);
    const stepAt = (): number => {
      const minutes = typeof run.stepMinutes === "function" ? run.stepMinutes(clock.now()) : (run.stepMinutes ?? 15);
      if (!(minutes >= 1)) throw new Error("A step is at least a minute.");
      return minutes * MINUTE;
    };
    const agent = run.agent ?? "wake+hourly";
    let rounds = 0;
    let next = clock.now().getTime() + stepAt();
    for (;;) {
      const stop = Math.min(next, end);
      for (;;) {
        const due = planned.filter((event) => event.at <= stop).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
        if (!due) break;
        planned.splice(planned.indexOf(due), 1);
        clock.set(new Date(Math.max(due.at, clock.now().getTime())));
        if (due.name) record("step", due.name);
        await due.run();
        await round();
        rounds += 1;
        await playAgent(agent === "wake+hourly" ? "wake" : agent);
        noteOutside();
      }
      clock.set(new Date(stop));
      await round();
      rounds += 1;
      await playAgent(agent);
      await run.each?.(clock.now());
      noteOutside();
      if (stop >= end) break;
      next = stop + stepAt();
    }
    return rounds;
  };

  let smsId = 0;
  /** A text from someone's phone to the account's line, delivered the way Twilio delivers it. */
  const textFrom = async (phone: string, body: string, options: { photos?: number } = {}): Promise<void> => {
    assertTestPhone(phone, "A text's sender");
    const photos = options.photos ?? 0;
    record("text-in", `From ${phone}: ${body}${photos > 0 ? ` (with ${photos} photo${photos === 1 ? "" : "s"})` : ""}`);
    const sid = `SMsim${++smsId}`;
    // A picture message names each photo by a link at the texting partner. The link is made up; the download is the stub above.
    const media: Record<string, string> = { NumMedia: String(photos) };
    for (let index = 0; index < photos; index += 1) {
      media[`MediaUrl${index}`] = `https://api.twilio.com/2010-04-01/Accounts/ACsimulated/Messages/MM${sid}/Media/ME${sid}x${index}`;
      media[`MediaContentType${index}`] = "image/jpeg";
    }
    const res = photos > 0 ? await m.twilio("/webhooks/twilio/cleaner-core", { MessageSid: sid, From: phone, To: SIM_LINE, Body: body, SmsStatus: "received", ...media }) : await m.text(SIM_LINE, phone, body, sid);
    if (res.status !== 200) throw new Error(`The service answered ${res.status} to a text from ${phone}.`);
  };

  /** Every text the fakes took for this phone, one-to-one and group, in order. */
  const textsTo = (phone: string): string[] => [...m.sms.sent.filter((item) => item.to === phone).map((item) => item.body), ...groups.posts.filter((post) => post.to.includes(phone)).map((post) => post.body)];

  /** A property on the account, with its flows turned on as /admin or set_flows would leave them. */
  const addProperty = (label: string, input: { address?: string; timeZone?: string; flows?: FlowName[]; checkoutTime?: string; checkInTime?: string } = {}) => {
    const added = m.registry.addProperty(accountId, label);
    for (const flow of input.flows ?? []) m.registry.setFlow(accountId, added.id, flow, true);
    const id = added.id;
    const get = (): Property => account().properties.find((property) => property.id === id)!;
    const root = propertyFolder(m.app.root, accountId, get());
    mkdirSync(root, { recursive: true });
    const hub = () => hubFor(root, { now: clock.now });
    const timeZone = input.timeZone ?? SIM_ZONE;
    hub().saveProperty({ nickname: label, address: input.address ?? "12 Scratch Lane, Teaneck, NJ 07666", timeZone, ...(input.checkoutTime ? { checkoutTime: input.checkoutTime } : {}), ...(input.checkInTime ? { checkInTime: input.checkInTime } : {}) });
    const calendarUrl = `https://calendar.example/${id}.ics`;
    calendars.set(calendarUrl, []);
    properties.push({ id, label });

    const property = {
      id,
      label,
      root,
      timeZone,
      calendarUrl,
      get,
      hub,
      ctx: () => propertyContext(m.hosted(), account(), get()),
      /** A tool call for this property. */
      tool: (name: string, args: Record<string, unknown> = {}) => tool(name, { property: id, ...args }),
      call: (name: string, args: Record<string, unknown> = {}) => call(name, { property: id, ...args }),
      approved: (name: string, args: Record<string, unknown> = {}) => approved(name, { property: id, ...args }),

      /** The made-up booking calendar. Setting it is what a booking, a change or a cancellation looks like to the service. */
      setStays(stays: SimStay[]): void {
        calendars.set(calendarUrl, stays.map((stay) => ({ ...stay })));
        record("calendar", `${label}'s calendar now has ${stays.length} ${stays.length === 1 ? "stay" : "stays"}: ${stays.map((stay) => `${stay.checkIn} to ${stay.checkout}`).join(", ") || "none"}.`);
      },
      stays: (): SimStay[] => (calendars.get(calendarUrl) ?? []).map((stay) => ({ ...stay })),
      /** Saves the made-up calendar as the property's booking calendar, as the host's link would be. */
      useCalendar(): void {
        hub().setCalendars({ calendars: [{ name: "Airbnb", url: calendarUrl }], done: true });
      },

      /**
       * Puts doors in the host's account at the fake lock partner, then picks them through the agent's tools
       * (get_locks, save_locks, lock_settings), each with the host's yes. Call it after setUpCleaning: connected
       * locks switch on only once the Alerts routine works.
       */
      async connectDoors(doors: { id: string; name: string }[], release: { cleaners?: ReleaseMode; pros?: ReleaseMode } = {}): Promise<LockDevice[]> {
        const devices = doors.map((door) => lockPartner.addDevice(accountId, door));
        for (const device of devices) lockDoors.set(device.id, { device, propertyId: id, timeZone });
        await tool("get_locks", { property: id });
        const saved = await approved("save_locks", { property: id, doors: devices.map((device) => device.id) });
        if (saved.structured?.connected === false) throw new Error(`Connected locks didn't switch on: ${saved.structured.next ?? saved.text}`);
        if (release.cleaners || release.pros) await approved("lock_settings", { property: id, ...release });
        return devices;
      },

      /**
       * Cleaner Core's whole setup through the agent's tools, as a host's chat walks it: the property, the people,
       * the made-up calendar, a made-up door code, texting, the checks and the usual times. Texts nobody but the
       * 555 numbers given. The host and the cleaner still have to reply YES, as in life.
       */
      async setUpCleaning(people: { host: string; cleaner: string; cleanerName: string } & Record<string, unknown>, times: { checkout?: string; checkIn?: string } = {}): Promise<void> {
        assertTestPhone(people.host, "The host's phone");
        assertTestPhone(people.cleaner, "The cleaner's phone");
        if (!get().flows.cleaning.on) await tool("set_flows", { property: id, cleaning: true });
        await tool("get_state", { property: id, choice: "cleaners" });
        await tool("save_property", { property: id, business: "Simulated Stays", address: hub().property().address, timeZone });
        await tool("save_people", { property: id, groupChat: "cleaner-only", ...people });
        await tool("save_calendar_link", { property: id, url: calendarUrl });
        await property.saveDoorCode();
        await tool("set_up_texting", { property: id });
        // The host's Alerts routine: a made-up address whose wake-ups the simulator records and never sends.
        await tool("save_alert_routine", { property: id, url: SIM_ROUTINE.url, token: SIM_ROUTINE.token });
        await tool("run_checks", { property: id });
        // The usual times are confirmed against a cleaning that's waiting for them: with no stay on the calendar yet, there is none.
        if (property.stays().length > 0) await tool("confirm_times", { property: id, checkout: times.checkout ?? "11:00", checkIn: times.checkIn ?? "16:00" });
      },

      /**
       * Fixer Core's setup through the agent's tools: on, the property, its calendars, the pros, and activated.
       * Returns each saved pro's id by name.
       */
      async setUpFixer(pros: ({ name: string; trades: string[]; reach: { phone?: string; email?: string } } & Record<string, unknown>)[]): Promise<Record<string, string>> {
        if (!get().flows.fixer.on) await tool("set_flows", { property: id, fixer: true });
        await tool("save_fixer_property", { property: id, address: hub().property().address, timeZone });
        await tool("save_fixer_sources", { property: id, done: true });
        const ids: Record<string, string> = {};
        for (const pro of pros) {
          if (pro.reach.phone) assertTestPhone(pro.reach.phone, `${pro.name}'s phone`);
          ids[pro.name] = String((await approved("save_pro", { property: id, ...pro })).structured?.proId);
        }
        await tool("save_fixer_settings", { property: id, prosDone: true });
        await tool("save_fixer_settings", { property: id, upkeepDone: true });
        await tool("activate_fixer", { property: id });
        return ids;
      },

      /**
       * Saves a door code for the property through its one-time upload link, as the host does. The digits are made
       * up here at run time and never shown: reports hide them like every other code.
       */
      async saveDoorCode(): Promise<void> {
        const code = String(randomInt(1000, 10000));
        codeValues.add(code);
        // Only Cleaner Core's setup has the upload link. Without it, the code is saved the way that link saves it.
        if (!get().flows.cleaning.on) {
          if (!m.hosted().secrets.tenant(accountId).CLEANER_CORE_PIN_KEY) m.hosted().secrets.set(accountId, { CLEANER_CORE_PIN_KEY: randomBytes(32).toString("base64") });
          if (!hub().doorAccess(property.ctx().env).save(code, undefined, undefined).ok) throw new Error("The made-up door code couldn't be saved.");
          return;
        }
        const link = await tool("save_door_code", { property: id });
        const path = new URL(String(link.structured?.uploadUrl)).pathname;
        const saved = await m.app.http(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
        if (saved.status !== 200) throw new Error(`Saving the made-up door code answered ${saved.status}.`);
      },

      /** The codes on one door now. A scenario may compare them; it must never print one. */
      codesOn: (deviceId: string): LiveCode[] => liveCodes(deviceId).filter((code) => !code.backup),

      /**
       * Someone types a code on a door's keypad at the current simulated time. The fake lock opens only for a code
       * it holds whose window covers this moment, and then reports the unlock through the lock partner's signed
       * webhook, as a real lock does. Pass the code's name on the lock, never its digits.
       */
      async keypad(deviceId: string, codeName: string, by?: string): Promise<KeypadResult> {
        const door = lockDoors.get(deviceId);
        if (!door) throw new Error(`No simulated door ${deviceId}.`);
        const who = by ?? `the holder of "${codeName}"`;
        const online = (await lockPartner.devices({ customerKey: accountId })).find((device) => device.id === deviceId)?.online !== false;
        const code = liveCodes(deviceId).find((item) => item.name === codeName);
        const now = clock.now().getTime();
        const result: KeypadResult = !online
          ? { opened: false, why: "offline" }
          : !code
            ? { opened: false, why: "no-such-code" }
            : now < Date.parse(code.window.from) || now >= Date.parse(code.window.until)
              ? { opened: false, why: "outside-window" }
              : { opened: true, codeName };
        if (!result.opened) {
          record("door", `${door.device.name}: ${who} typed the code and the lock stayed shut (${WHY_SHUT[result.why]}).`);
          return result;
        }
        const event = lockPartner.webhook({ id: `sim-unlock-${++smsId}`, kind: "unlock", partnerType: "lock.unlocked", at: clock.iso(), accountId: door.device.accountId, deviceId, codeId: code!.codeId, codeName, side: "outside", method: "keypad", customerKey: accountId });
        const res = await m.app.http(LOCK_WEBHOOK_PATH, { method: "POST", headers: { "content-type": "application/json", ...event.headers }, body: event.body });
        if (res.status !== 200) throw new Error(`The service answered ${res.status} to the lock's unlock event.`);
        record("door", `${door.device.name}: ${who} typed the code and the lock opened.`);
        return result;
      },

      /** The door is locked from outside at the current simulated time, as when someone leaves. */
      async lockUp(deviceId: string, by = "someone"): Promise<void> {
        const door = lockDoors.get(deviceId);
        if (!door) throw new Error(`No simulated door ${deviceId}.`);
        const event = lockPartner.webhook({ id: `sim-lock-${++smsId}`, kind: "lock", partnerType: "lock.locked", at: clock.iso(), accountId: door.device.accountId, deviceId, side: "outside", method: "keypad", customerKey: accountId });
        const res = await m.app.http(LOCK_WEBHOOK_PATH, { method: "POST", headers: { "content-type": "application/json", ...event.headers }, body: event.body });
        if (res.status !== 200) throw new Error(`The service answered ${res.status} to the lock's lock event.`);
        record("door", `${door.device.name}: ${by} locked the door from outside.`);
      },

      /**
       * Links the fake Ring account and picks these outdoor cameras, through the service's own pages and tools:
       * the one-time link, the host's yes on the consent page, Ring's code, Ring's redirect, Connect, pick_cameras.
       */
      async connectCameras(cameras: { id: string; name: string }[]): Promise<void> {
        if (!features.includes("cameras")) throw new Error("Turn the cameras switch on for this simulation first.");
        cameraPartner.cameras = [...cameraPartner.cameras, ...cameras];
        const form = { "content-type": "application/x-www-form-urlencoded" };
        const link = new URL(String((await tool("connect_cameras", { property: id })).structured?.link));
        const agreed = await m.app.http(link.pathname, { method: "POST", headers: form, body: "agree=yes" });
        const cookie = String((agreed.headers["set-cookie"] as string[] | undefined)?.[0] ?? "").split(";")[0]!;
        await m.app.http("/cameras/ring/token", { method: "POST", headers: form, body: new URLSearchParams({ code: "good-code", client_id: FAKE_CLIENT_ID }).toString() });
        const { nonce, time } = cameraPartner.redirect();
        await m.app.http(`/cameras/ring/link?nonce=${nonce}&time=${time}`, { headers: { cookie } });
        const done = await m.app.http("/cameras/ring/link", { method: "POST", headers: { ...form, cookie }, body: new URLSearchParams({ nonce, time }).toString() });
        if (done.status !== 200) throw new Error(`Linking the fake Ring account answered ${done.status}.`);
        await tool("pick_cameras", { property: id, cameras: cameras.map((camera) => ({ deviceId: camera.id, outdoor: true })) });
      },

      /**
       * A camera sees motion at the current simulated time and the fake Ring posts its signed webhook. `shows` is
       * what the still holds when the service asks for it; "no-recording" is an event Ring kept no video for.
       */
      async motion(deviceId: string, shows: { people?: number; vehicles?: number; animals?: number } | "no-recording", label: "human" | "vehicle" | "other_motion" | "package_delivery" = "human"): Promise<string> {
        const eventId = `sim-cam-${++smsId}`;
        const when = clock.iso();
        shown.set(stillKey(deviceId, when), shows === "no-recording" ? shows : { people: shows.people ?? 0, vehicles: shows.vehicles ?? 0, animals: shows.animals ?? 0 });
        const delivery = cameraPartner.webhook({ id: eventId, at: when, deviceId, kind: "motion", label });
        const res = await m.app.http("/webhooks/ring", { method: "POST", headers: delivery.headers, body: delivery.body.toString() });
        if (res.status !== 200) throw new Error(`The service answered ${res.status} to the camera's event.`);
        const name = cameraPartner.cameras.find((camera) => camera.id === deviceId)?.name ?? deviceId;
        record("camera", shows === "no-recording" ? `${name}: motion (${label}), and Ring kept no recording of it.` : `${name}: motion (${label}) showing ${shows.people ?? 0} people, ${shows.vehicles ?? 0} vehicles, ${shows.animals ?? 0} animals.`);
        return eventId;
      },

      /** A camera drops offline, or comes back, at the current simulated time: the fake Ring posts its signed webhook. */
      async cameraStatus(deviceId: string, status: "offline" | "online"): Promise<void> {
        if (status === "offline") cameraPartner.offline.add(deviceId);
        else cameraPartner.offline.delete(deviceId);
        const delivery = cameraPartner.webhook({ id: `sim-cam-${++smsId}`, at: clock.iso(), deviceId, kind: status });
        const res = await m.app.http("/webhooks/ring", { method: "POST", headers: delivery.headers, body: delivery.body.toString() });
        if (res.status !== 200) throw new Error(`The service answered ${res.status} to the camera's status.`);
        const name = cameraPartner.cameras.find((camera) => camera.id === deviceId)?.name ?? deviceId;
        record("camera", status === "offline" ? `${name}: went offline.` : `${name}: back online.`);
      },

      /** Writes one of the property's record files directly. For setup a scenario doesn't want to walk through tool by tool. */
      write(name: string, body: unknown): void {
        writeFileSync(join(root, name), JSON.stringify(body, null, 2));
      },

      /** Reads one of the property's record files, like host-alerts.json. Undefined when it isn't there. */
      read(name: string): unknown {
        const path = join(root, name);
        return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
      },
    };
    return property;
  };

  /** A note in the timeline, for the report. */
  const note = (text: string) => record("note", text);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    m.close();
    closeHostedApps();
    setLockAdapter(undefined);
    setCameraProviderForTests(undefined);
    setCleanerGroupFetch(undefined);
    setCleanerPhotoFetch(undefined);
    resetFixerDesks();
    resetHubs();
    resetPeople();
    resetLockDesks();
    resetVisitLogCache();
    resetHostAlertClock();
    vi.useRealTimers();
  };

  return {
    clock,
    m,
    accountId,
    accountRoot,
    account,
    token,
    call,
    tool,
    approved,
    addProperty,
    at,
    lookAt,
    runUntil,
    round,
    textFrom,
    textsTo,
    whenTexted,
    whenHostTold,
    /** Every text the fakes took, to anyone. */
    texts: () => m.sms.sent.map((item) => ({ to: item.to, body: item.body })),
    groupPosts: () => groups.posts,
    wakes: () => m.wakes,
    lockPartner,
    cameraPartner,
    counter,
    timeline,
    /** What the host's agent was given to tell the host, in order. */
    hostNews,
    agentCheck,
    note,
    /** Hides every code value the simulation made, for anything a person will read. */
    redact,
    close,
  };
}

export type SimWorld = Awaited<ReturnType<typeof simWorld>>;
export type SimProperty = ReturnType<SimWorld["addProperty"]>;
export { SimSafetyError };
