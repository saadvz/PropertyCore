import { drainAllTenants, tickAllFixers, type HostedCleaner } from "../cleaner-core/hosted/router";
import { tickAllCameras } from "./cameras";
import { tickAllHostAlerts } from "./hostAlerts";
import { tickAllLocks } from "./locks";

/**
 * One round of the shared service's clock, in the order the service runs it: every account's waiting wake-ups,
 * then Fixer Core's clock (booked visits start, code texts go once), the lock clock, the cameras' clock, and the
 * host alerts (missed visits, the night's check, packages not seen, camera health), each behind its own switch.
 *
 * The service's timer calls this every few seconds. The simulator in test/sim calls it too, at each step of a
 * made-up clock, so a simulated week runs exactly what the service runs. It reads the time only from `h.now()`.
 */
export function hostedClockRound(h: HostedCleaner): Promise<void> {
  return drainAllTenants(h)
    .catch(() => undefined)
    .then(() => tickAllFixers(h))
    .then(() => tickAllLocks(h).catch(() => undefined))
    .then(() => tickAllCameras(h).catch(() => undefined))
    .then(() => tickAllHostAlerts(h).catch(() => undefined));
}
