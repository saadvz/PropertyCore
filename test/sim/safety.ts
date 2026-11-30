import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";

/**
 * What keeps a simulation away from real people and from the hosted service. Every check here stops the run with
 * an error; none of them is a warning.
 *
 * - It runs only under the test runner, where test/noPaidApis.ts has already blocked every network address but
 *   this computer's own. The simulator proves that block is in place before it starts.
 * - It refuses to start in a shell that looks like the hosted service or that holds real service credentials.
 * - Its records live in a fresh folder under the system's temporary folder, and nowhere else.
 * - Every text it "sends" goes to a fake, and only to a 555-01xx style test number.
 */

export class SimSafetyError extends Error {
  constructor(message: string) {
    super(`Simulation stopped: ${message}`);
    this.name = "SimSafetyError";
  }
}

/** North American test numbers: +1 555 555 01xx, the ones the repo's tests already use. */
export const TEST_PHONE = /^\+1555555\d{4}$/;

export function assertTestPhone(phone: string, what = "A phone number"): void {
  if (!TEST_PHONE.test(phone)) throw new SimSafetyError(`${what} isn't a 555 test number. A simulation never uses a real phone.`);
}

/** Names that mean this shell is the hosted service, or holds what would let code reach a real partner. */
const HOSTED_OR_REAL = /^(RAILWAY_(ENVIRONMENT|SERVICE|PROJECT|VOLUME|DEPLOYMENT).*|TOURCORE_HOME|SEAM_API_KEY|SEAM_WEBHOOK_SECRET|RING_CLIENT_ID|RING_CLIENT_SECRET|RING_WEBHOOK_SECRET|CAMERA_TOKEN_KEY|CLEANER_CORE_PIN_KEY|CLEANER_CORE_ADMIN_PASSWORD)$/;

/** The process environment must hold nothing from the hosted service. The simulated service gets its own made-up values. */
export function assertNotHosted(env: NodeJS.ProcessEnv = process.env): void {
  const found = Object.keys(env).filter((name) => HOSTED_OR_REAL.test(name) && env[name]);
  if (found.length > 0) throw new SimSafetyError(`this shell has ${found.join(", ")} set, so it may be the hosted service or hold real credentials. Run the simulation in a clean shell.`);
}

/** The simulated service's folder must be a temporary one. */
export function assertTempFolder(root: string): void {
  const base = resolve(tmpdir());
  if (!resolve(root).startsWith(base + sep)) throw new SimSafetyError("the service's folder isn't under the temporary folder.");
}

/** Proves the test runner's network block is on: a call to any address but this computer's must be refused before it leaves. */
export async function assertNetworkBlocked(): Promise<void> {
  let refused = false;
  try {
    await fetch("https://simulation-must-not-reach.invalid/");
  } catch (error) {
    refused = error instanceof Error && error.message.startsWith("Tests may not call");
  }
  if (!refused) throw new SimSafetyError("the network isn't blocked. Run simulations with `npm test` or `npm run simulate`, which load test/noPaidApis.ts first.");
}

/**
 * Hides every code value a simulation made or saved, in anything written for a person to read. Longest first, so a
 * code that contains another is hidden whole.
 */
export function redactor(values: () => Iterable<string>): (text: string) => string {
  return (text) => {
    let out = text;
    for (const value of [...new Set(values())].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(value).join("[code]");
    return out;
  };
}
