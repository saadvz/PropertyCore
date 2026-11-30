import { createHmac, timingSafeEqual } from "node:crypto";
import { CodeValueRefused, type CodeOnDevice, type CodeStatus, type CodeWindow, type DeviceKind, type LockAdapter, type LockDevice, type LockEventKind, type LockWebhookEvent, type SensorReport } from "./adapter";

/**
 * The lock partner's implementation of the lock adapter (#180): Seam's HTTP API, using access codes.
 * It's the only file that talks to Seam. The API key and webhook secret come from the service's
 * environment (SEAM_API_KEY, SEAM_WEBHOOK_SECRET); neither is ever logged, returned or put in an
 * error. A code value is sent to Seam only in createCode, and read back only from a backup code.
 * Tests pass a stub `fetch`; nothing in the test suite reaches Seam.
 *
 * Devices are found the documented way: the sign-in copies the customer key (the account id) to the
 * connected account, so connected_accounts/list by customer key, then devices/list by those account
 * ids. A device or account the partner returns for any other key is dropped, so one Property Core
 * account never sees another's devices.
 *
 * To confirm in the sandbox run (spec, "Left to the builder"): the event names mapped below, and
 * whether Access Grants give the same codes, events and backup codes on a Yale lock. Until then,
 * access codes.
 */

export const SEAM_API = "https://connect.getseam.com";
/** A signed webhook older than this is refused, so a captured one can't be replayed later. */
const WEBHOOK_TOLERANCE_MS = 5 * 60_000;
/** A window this long or longer is a standing code: made with no start or end on the lock. */
const ONGOING_MS = 5 * 365 * 24 * 3600_000;

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface SeamOptions {
  apiKey: string;
  webhookSecret?: string;
  fetch?: Fetch;
  now?: () => Date;
  base?: string;
  /** Waits between polls of a simulated keypad entry. Tests pass one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * How a simulated keypad entry ended (#303). `refused` means nothing was typed: the workspace isn't a sandbox, the
 * code isn't there, or the door was left unlocked and wouldn't lock. `rejected` means the partner turned the entry
 * itself down with an HTTP error. `lockedFirst` says the door was found unlocked and was locked before the entry.
 */
export type KeypadEntryResult =
  | { status: "success" | "pending"; lockedFirst?: true }
  | { status: "error"; errorType?: string; lockedFirst?: true }
  | { status: "rejected"; httpStatus: number; errorType?: string; lockedFirst?: true }
  | { status: "refused"; reason: "not-sandbox" | "not-on-device" | "no-code" | "would-not-lock"; httpStatus?: number };

/** Polls of a pending keypad entry, a second apart, before it's reported as still pending. */
const KEYPAD_POLLS = 10;

/** A Seam error, without the request or the response body. */
export class SeamError extends Error {
  constructor(
    readonly status: number,
    readonly type: string | undefined,
  ) {
    super(`The lock partner answered ${status}${type ? ` (${type})` : ""}.`);
  }
}

interface ActionAttempt {
  action_attempt_id?: string;
  status?: string;
  error?: { type?: string } | null;
}

interface SeamAccessCode {
  access_code_id: string;
  status?: string;
  code?: string;
  /** A time-bound code's start. Before it, the partner lists the code as "unset": made, not on the lock yet. */
  starts_at?: string;
  errors?: { error_code?: string }[];
}

interface SeamDevice {
  device_id: string;
  connected_account_id?: string;
  device_type?: string;
  display_name?: string;
  can_program_online_access_codes?: boolean;
  properties?: { online?: boolean; battery_level?: number; name?: string; supported_code_lengths?: number[]; supports_backup_access_code_pool?: boolean; locked?: boolean };
}

const EVENT_KINDS: Record<string, LockEventKind> = {
  "access_code.set_on_device": "code-set",
  "access_code.failed_to_set_on_device": "code-failed",
  "access_code.removed_from_device": "code-removed",
  "lock.unlocked": "unlock",
  "lock.locked": "lock",
  "device.low_battery": "battery-low",
  "device.disconnected": "offline",
  "device.connected": "online",
  "connected_account.connected": "account-connected",
  "connected_account.disconnected": "account-disconnected",
  // The host or the partner's console removed the account, with its devices and codes: the same fix, a fresh sign-in.
  "connected_account.deleted": "account-disconnected",
  "connected_account.completed_first_sync_after_reconnection": "account-synced",
  // Sensors connected through the lock partner (#240): a thermostat past its temperature threshold, and a noise sensor.
  "thermostat.temperature_threshold_exceeded": "sensor-alert",
  "thermostat.temperature_threshold_no_longer_exceeded": "sensor-clear",
  "noise_sensor.noise_threshold_triggered": "sensor-alert",
};

/**
 * What a sensor event says, from the partner's own fields: `temperature_celsius` with `lower_limit_celsius` and
 * `upper_limit_celsius` on a thermostat threshold event, and a noise threshold event with no number.
 */
function sensorOf(eventType: string, raw: Record<string, unknown>): SensorReport | undefined {
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  if (eventType === "noise_sensor.noise_threshold_triggered") return { reading: "noise" };
  const celsius = num(raw.temperature_celsius);
  if (eventType === "thermostat.temperature_threshold_no_longer_exceeded") return { reading: "clear", ...(celsius !== undefined ? { celsius } : {}) };
  if (eventType !== "thermostat.temperature_threshold_exceeded") return undefined;
  const lower = num(raw.lower_limit_celsius);
  const upper = num(raw.upper_limit_celsius);
  if (celsius !== undefined && lower !== undefined && celsius < lower) return { reading: "too-cold", celsius, limitCelsius: lower };
  if (celsius !== undefined && upper !== undefined && celsius > upper) return { reading: "too-warm", celsius, limitCelsius: upper };
  // Past a limit the event doesn't name: a cold house is the costly case, so it's read as too cold.
  const reading = lower !== undefined || upper === undefined ? "too-cold" : "too-warm";
  const limit = reading === "too-cold" ? lower : upper;
  return { reading, ...(celsius !== undefined ? { celsius } : {}), ...(limit !== undefined ? { limitCelsius: limit } : {}) };
}

function kindOf(eventType: string): LockEventKind {
  const known = EVENT_KINDS[eventType];
  if (known) return known;
  if (/backup/.test(eventType) && /(low|exhaust|empty)/.test(eventType)) return "backup-low";
  return "other";
}

function deviceKind(device: SeamDevice): DeviceKind {
  const type = device.device_type ?? "";
  if (/thermostat/.test(type)) return "thermostat";
  if (/noise|minut|noiseaware/.test(type)) return "noise-sensor";
  if (/lock/.test(type) || device.properties?.locked !== undefined || device.can_program_online_access_codes) return "lock";
  return "other";
}

function codeStatusOf(code: SeamAccessCode, now: Date): CodeStatus {
  if ((code.errors ?? []).some((error) => /fail|error/.test(error.error_code ?? ""))) return "failed";
  if (code.status === "set") return "set";
  // A time-bound code waits as "unset" until its window opens: it is scheduled, not gone (23 Nov Grok retest).
  if (code.status === "unset" && code.starts_at && Date.parse(code.starts_at) > now.getTime()) return "scheduled";
  if (code.status === "removing" || code.status === "unset") return "removed";
  return "programming";
}

export class SeamLockAdapter implements LockAdapter {
  private readonly fetchImpl: Fetch;
  private readonly now: () => Date;
  private readonly base: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: SeamOptions) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => new Date());
    this.base = options.base ?? SEAM_API;
    this.sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  private async call<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json", "Seam-Sdk-Name": "property-core" },
      body: JSON.stringify(body),
    });
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      parsed = undefined;
    }
    if (res.status < 200 || res.status >= 300) {
      const type = (parsed as { error?: { type?: string } } | undefined)?.error?.type;
      throw new SeamError(res.status, typeof type === "string" ? type.slice(0, 80) : undefined);
    }
    return parsed as T;
  }

  async connectLink(input: { customerKey: string; kind: "locks" | "sensors" }): Promise<{ url: string; linkId: string }> {
    const reply = await this.call<{ connect_webview: { connect_webview_id: string; url: string } }>("/connect_webviews/create", {
      customer_key: input.customerKey,
      custom_metadata: { property_core_kind: input.kind },
    });
    return { url: reply.connect_webview.url, linkId: reply.connect_webview.connect_webview_id };
  }

  async accounts(input: { customerKey: string }): Promise<{ id: string; disconnected?: boolean }[]> {
    const reply = await this.call<{ connected_accounts?: { connected_account_id?: unknown; customer_key?: unknown; errors?: unknown }[] }>("/connected_accounts/list", { customer_key: input.customerKey });
    return (reply.connected_accounts ?? [])
      .filter((account) => typeof account.connected_account_id === "string" && account.connected_account_id && account.customer_key === input.customerKey)
      .map((account) => {
        const errors = Array.isArray(account.errors) ? (account.errors as { error_code?: unknown }[]) : [];
        const disconnected = errors.some((error) => error?.error_code === "account_disconnected");
        return { id: account.connected_account_id as string, ...(disconnected ? { disconnected: true } : {}) };
      });
  }

  async removeAccount(input: { customerKey: string; accountId: string }): Promise<void> {
    // Only an account the partner lists under this customer key: one Property Core account never removes another's.
    if (!(await this.accounts({ customerKey: input.customerKey })).some((account) => account.id === input.accountId)) return;
    try {
      await this.call("/connected_accounts/delete", { connected_account_id: input.accountId });
    } catch (error) {
      if (error instanceof SeamError && error.status === 404) return;
      throw error;
    }
  }

  async devices(input: { customerKey: string }): Promise<LockDevice[]> {
    const ids = new Set((await this.accounts(input)).map((account) => account.id));
    if (ids.size === 0) return [];
    const reply = await this.call<{ devices?: SeamDevice[] }>("/devices/list", { connected_account_ids: [...ids] });
    const mine = (reply.devices ?? []).filter((device) => typeof device.device_id === "string" && device.connected_account_id !== undefined && ids.has(device.connected_account_id));
    return mine.map((device) => ({
      id: device.device_id,
      accountId: device.connected_account_id!,
      name: (device.display_name ?? device.properties?.name ?? "A lock").slice(0, 60),
      kind: deviceKind(device),
      online: device.properties?.online !== false,
      ...(typeof device.properties?.battery_level === "number" ? { battery: device.properties.battery_level } : {}),
      ...(Array.isArray(device.properties?.supported_code_lengths) ? { codeLengths: device.properties.supported_code_lengths } : {}),
      ...(typeof device.properties?.supports_backup_access_code_pool === "boolean" ? { backupCodes: device.properties.supports_backup_access_code_pool } : {}),
    }));
  }

  private ongoing(window: CodeWindow): boolean {
    return Date.parse(window.until) - this.now().getTime() >= ONGOING_MS;
  }

  private timing(window: CodeWindow): Record<string, string> {
    return this.ongoing(window) ? {} : { starts_at: window.from, ends_at: window.until };
  }

  async createCode(input: { deviceId: string; code: string; name: string; window: CodeWindow }): Promise<CodeOnDevice> {
    try {
      const reply = await this.call<{ access_code: SeamAccessCode }>("/access_codes/create", {
        device_id: input.deviceId,
        code: input.code,
        name: input.name,
        ...this.timing(input.window),
        // The partner's backup codes are for time-bound codes only: a standing (ongoing) code asks for none (#180 sandbox run).
        ...(this.ongoing(input.window) ? {} : { use_backup_access_code_pool: true }),
      });
      return { codeId: reply.access_code.access_code_id, status: codeStatusOf(reply.access_code, this.now()) };
    } catch (error) {
      // A code value the lock already holds is a clash, not a failure: the caller tries a new value.
      if (error instanceof SeamError && /duplicate|already|code_in_use/.test(error.type ?? "")) throw new CodeValueRefused(input.deviceId);
      throw error;
    }
  }

  async moveCode(input: { deviceId: string; codeId: string; window: CodeWindow }): Promise<CodeOnDevice> {
    await this.call("/access_codes/update", { access_code_id: input.codeId, ...this.timing(input.window) });
    return this.codeStatus(input);
  }

  async removeCode(input: { deviceId: string; codeId: string }): Promise<void> {
    try {
      await this.call("/access_codes/delete", { access_code_id: input.codeId });
    } catch (error) {
      // Already gone is fine.
      if (error instanceof SeamError && error.status === 404) return;
      throw error;
    }
  }

  async codeStatus(input: { deviceId: string; codeId: string }): Promise<CodeOnDevice> {
    try {
      const reply = await this.call<{ access_code: SeamAccessCode }>("/access_codes/get", { access_code_id: input.codeId });
      return { codeId: input.codeId, status: codeStatusOf(reply.access_code, this.now()) };
    } catch (error) {
      if (error instanceof SeamError && error.status === 404) return { codeId: input.codeId, status: "removed" };
      throw error;
    }
  }

  async backupCode(input: { deviceId: string; codeId?: string; name: string; window: CodeWindow }): Promise<{ codeId: string; code: string } | undefined> {
    if (!input.codeId) return undefined;
    try {
      const reply = await this.call<{ backup_access_code?: SeamAccessCode }>("/access_codes/pull_backup_access_code", { access_code_id: input.codeId });
      const backup = reply.backup_access_code;
      return backup?.access_code_id && typeof backup.code === "string" ? { codeId: backup.access_code_id, code: backup.code } : undefined;
    } catch (error) {
      if (error instanceof SeamError && error.status < 500) return undefined;
      throw error;
    }
  }

  /** True only when the partner says this key's workspace is a sandbox. Any other answer is false (#303). */
  async isSandbox(): Promise<boolean> {
    try {
      const reply = await this.call<{ workspace?: { is_sandbox?: unknown } }>("/workspaces/get", {});
      return reply?.workspace?.is_sandbox === true;
    } catch {
      return false;
    }
  }

  /** Polls an action attempt a second apart until it's no longer pending, at most KEYPAD_POLLS times. */
  private async settle(attempt: ActionAttempt | undefined): Promise<ActionAttempt | undefined> {
    for (let poll = 0; attempt?.status === "pending" && attempt.action_attempt_id && poll < KEYPAD_POLLS; poll++) {
      await this.sleep(1000);
      attempt = (await this.call<{ action_attempt?: ActionAttempt }>("/action_attempts/get", { action_attempt_id: attempt.action_attempt_id }))?.action_attempt;
    }
    return attempt;
  }

  /**
   * Sandbox only (#303): a door left unlocked is locked first, because the partner answers a keypad entry on an
   * unlocked sandbox door with a bare 400 (25 Nov live run). Gives back whether it locked the door. An unreadable
   * state is left alone: the entry is tried as it is.
   */
  private async lockIfUnlocked(deviceId: string): Promise<{ lockedFirst: boolean } | { httpStatus?: number }> {
    let locked: unknown;
    try {
      locked = (await this.call<{ device?: SeamDevice }>("/devices/get", { device_id: deviceId }))?.device?.properties?.locked;
    } catch {
      return { lockedFirst: false };
    }
    if (locked !== false) return { lockedFirst: false };
    try {
      const attempt = await this.settle((await this.call<{ action_attempt?: ActionAttempt }>("/locks/lock_door", { device_id: deviceId }))?.action_attempt);
      return attempt?.status === "success" ? { lockedFirst: true } : {};
    } catch (error) {
      return error instanceof SeamError ? { httpStatus: error.status } : {};
    }
  }

  /**
   * Sandbox only (#303): types one Property Core code on a sandbox lock's keypad, so a real unlock event
   * comes back through the webhook. For the operator's command, never an agent tool, and not on the
   * LockAdapter interface. The workspace is checked first; the code's value is read from the partner and
   * sent straight back to it, and is never returned, logged or put in an error. A door left unlocked is
   * locked first.
   */
  async simulateKeypadEntry(input: { deviceId: string; codeId: string }): Promise<KeypadEntryResult> {
    if (!(await this.isSandbox())) return { status: "refused", reason: "not-sandbox" };
    const reply = await this.call<{ access_code?: SeamAccessCode & { device_id?: string } }>("/access_codes/get", { access_code_id: input.codeId });
    const found = reply?.access_code;
    if (!found || found.device_id !== input.deviceId) return { status: "refused", reason: "not-on-device" };
    if (typeof found.code !== "string" || !/^\d{4,8}$/.test(found.code)) return { status: "refused", reason: "no-code" };
    const door = await this.lockIfUnlocked(input.deviceId);
    if (!("lockedFirst" in door)) return { status: "refused", reason: "would-not-lock", ...(door.httpStatus ? { httpStatus: door.httpStatus } : {}) };
    const first = door.lockedFirst ? { lockedFirst: true as const } : {};
    let started: ActionAttempt | undefined;
    try {
      started = (await this.call<{ action_attempt?: ActionAttempt }>("/locks/simulate/keypad_code_entry", { device_id: input.deviceId, code: found.code }))?.action_attempt;
    } catch (error) {
      if (!(error instanceof SeamError)) throw error;
      return { status: "rejected", httpStatus: error.status, ...(error.type ? { errorType: error.type } : {}), ...first };
    }
    const attempt = await this.settle(started);
    if (attempt?.status === "success") return { status: "success", ...first };
    if (attempt?.status === "pending") return { status: "pending", ...first };
    const type = attempt?.error?.type;
    return { status: "error", ...(typeof type === "string" && type ? { errorType: type.slice(0, 80) } : {}), ...first };
  }

  /**
   * Seam signs webhooks the Svix way: HMAC-SHA256 over `id.timestamp.body` with the secret after its
   * "whsec_" prefix, base64-decoded; the svix-signature header lists "v1,<base64>" signatures. A
   * webhook with no secret configured, a bad or old signature, or an unreadable body is refused.
   */
  parseWebhook(input: { headers: Record<string, string | string[] | undefined>; body: string }): LockWebhookEvent | undefined {
    const secret = this.options.webhookSecret?.trim();
    if (!secret) return undefined;
    const header = (name: string) => {
      const raw = input.headers[name];
      return Array.isArray(raw) ? raw[0] : raw;
    };
    const id = header("svix-id");
    const timestamp = header("svix-timestamp");
    const signatures = header("svix-signature");
    if (!id || !timestamp || !signatures || !/^\d{1,12}$/.test(timestamp)) return undefined;
    if (Math.abs(this.now().getTime() - Number(timestamp) * 1000) > WEBHOOK_TOLERANCE_MS) return undefined;
    let key: Buffer;
    try {
      key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    } catch {
      return undefined;
    }
    const want = createHmac("sha256", key).update(`${id}.${timestamp}.${input.body}`).digest();
    const matched = signatures.split(" ").some((part) => {
      const [version, value] = part.split(",");
      if (version !== "v1" || !value) return false;
      const got = Buffer.from(value, "base64");
      return got.length === want.length && timingSafeEqual(got, want);
    });
    if (!matched) return undefined;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(input.body) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
    const eventId = str(raw.event_id) ?? id;
    const eventType = str(raw.event_type);
    if (!eventType) return undefined;
    const at = str(raw.occurred_at) ?? str(raw.created_at) ?? this.now().toISOString();
    const method = str(raw.method);
    const battery = typeof raw.battery_level === "number" ? raw.battery_level : undefined;
    return {
      id: eventId,
      kind: kindOf(eventType),
      partnerType: eventType,
      at,
      ...(str(raw.connected_account_id) ? { accountId: str(raw.connected_account_id)! } : {}),
      ...(str(raw.device_id) ? { deviceId: str(raw.device_id)! } : {}),
      ...(str(raw.access_code_id) ? { codeId: str(raw.access_code_id)! } : {}),
      ...(str(raw.access_code_name) ? { codeName: str(raw.access_code_name)! } : {}),
      ...(method ? { method } : {}),
      ...(eventType === "lock.unlocked" && method === "keycode" ? { side: "outside" as const } : {}),
      ...(battery !== undefined ? { battery } : {}),
      ...(str(raw.customer_key) ? { customerKey: str(raw.customer_key)! } : {}),
      ...(sensorOf(eventType, raw) ? { sensor: sensorOf(eventType, raw)! } : {}),
    };
  }
}

/** The partner's adapter from the service's environment, or undefined when the key isn't set. */
export function seamFromEnv(env: NodeJS.ProcessEnv): SeamLockAdapter | undefined {
  const apiKey = env.SEAM_API_KEY?.trim();
  if (!apiKey) return undefined;
  const webhookSecret = env.SEAM_WEBHOOK_SECRET?.trim();
  return new SeamLockAdapter({ apiKey, ...(webhookSecret ? { webhookSecret } : {}) });
}
