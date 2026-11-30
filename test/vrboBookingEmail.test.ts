import { afterEach, describe, expect, it } from "vitest";
import type { LiveDesk } from "../src/cleaner-core/liveDesk";
import { setStayCodeHook } from "../src/cleaner-core/stayCodeHook";
import type { BookingEmailInput } from "../src/hub/airbnbEmail";
import { readBookingEmails, stayForNight, waitingStays } from "../src/hub/bookingEmails";
import type { BookingSource } from "../src/hub/bookingSources";
import { hubFor } from "../src/hub/hub";
import type { Feature } from "../src/features/features";
import { sampleEmail } from "./airbnbEmails";
import { deskFeatures } from "./featureEnv";
import { PIN_KEY, cleanupDesks, liveOneToOne, ok, testClock } from "./cleanerDeskHarness";

/**
 * Vrbo's instant bookings through Property Core's own reader, and guests' words that come from the
 * booking senders (#263, 29 Nov). The harness calendar has stay-b, Oct 18 to 22; these bookings are
 * stay-b. Made-up emails in the real layouts (test/fixtures/vrbo-emails), 555 numbers only.
 */

const hookCalls: unknown[] = [];

afterEach(() => {
  setStayCodeHook(undefined);
  hookCalls.length = 0;
  cleanupDesks();
});

const GMAIL_FAIL = (domain: string) => `Authentication-Results: mx.google.com; dkim=pass header.d=evil.example; spf=pass smtp.mailfrom=a@evil.example; dmarc=fail header.from=${domain}`;
const vrbo = (name: string) => sampleEmail(name, "2026-10-14T15:00:00.000Z", "test/fixtures/vrbo-emails");
const bookingCom = (name: string) => sampleEmail(name, "2026-10-14T15:00:00.000Z", "test/fixtures/booking-com-emails");
const MADE_UP = { kind: "changed", reference: "HA-7QX2KD", checkIn: { date: "2026-10-18" }, checkout: { date: "2026-10-22", time: "18:00" } };

async function opened(features: Feature[] = ["booking-platforms", "vrbo-reader"], sources: Partial<BookingSource>[] = [{ platform: "airbnb" }, { platform: "vrbo" }]) {
  const clock = testClock();
  setStayCodeHook({
    async windowMoved(input) {
      hookCalls.push({ moved: input.jobId });
    },
    async stayCancelled(input) {
      hookCalls.push({ cancelled: input.jobId });
    },
  });
  const desk = await liveOneToOne(clock.now);
  Object.assign(desk.env, deskFeatures(...features));
  expect(hubFor(desk.root, { now: clock.now }).setBookingSources(sources).ok).toBe(true);
  return desk;
}

const read = (desk: LiveDesk, email: BookingEmailInput, more: { extracted?: unknown; confirmation?: string; thisListing?: boolean } = {}) => desk.readBookingEmail({ email, ...more }, PIN_KEY);

/** Reads the instant booking, saying yes once to "is Vrbo #4417203 this property?". */
async function readConfirmingListing(desk: LiveDesk, email: BookingEmailInput) {
  const first = ok(await read(desk, email));
  expect(first).toMatchObject({ outcome: "mismatch", listing: "Vrbo #4417203" });
  expect(String(first.next)).toContain('Vrbo listing "Vrbo #4417203"');
  return ok(await read(desk, email, { thisListing: true }));
}

describe("Vrbo's instant booking, with the Vrbo reader on", () => {
  it("is read without the host's yes, once the host says the listing is this property", async () => {
    const { desk, root } = await opened();
    const applied = await readConfirmingListing(desk, vrbo("instant-booking"));
    expect(applied).toMatchObject({ outcome: "applied", confirmationCode: "HA-7QX2KD", guests: 3 });
    expect(applied).not.toHaveProperty("confirmation");
    expect(stayForNight(root, "2026-10-19")).toMatchObject({ platform: "vrbo", vouchedBy: "reader", confirmationCode: "HA-7QX2KD", guests: 3 });
    expect(waitingStays(root)).toEqual([]);
    expect(readBookingEmails(root).at(-1)).toMatchObject({ outcome: "applied", readBy: "vrbo" });
    expect(readBookingEmails(root).at(-1)).not.toHaveProperty("hostConfirmed");
  });

  it("reads one from Vrbo's newer sender for a property that saved the pre-filled one", async () => {
    const { desk, root } = await opened();
    await readConfirmingListing(desk, { ...vrbo("instant-booking"), from: "Vrbo <no-reply@vrbo.com>" });
    expect(stayForNight(root, "2026-10-19")).toMatchObject({ platform: "vrbo", vouchedBy: "reader" });
  });

  it("a Vrbo email it can't read (a cancellation, say) still waits on the host's yes", async () => {
    const { desk, root } = await opened();
    const email: BookingEmailInput = { ...vrbo("instant-booking"), subject: "Reservation cancelled: HA-7QX2KD", messageId: "<vrbo-cancel@example.test>" };
    const reply = ok(await read(desk, email, { extracted: { kind: "cancelled", reference: "HA-7QX2KD", checkIn: { date: "2026-10-18" }, checkout: { date: "2026-10-22" } } }));
    expect(reply).toMatchObject({ outcome: "awaiting-host", platform: "vrbo" });
    expect(stayForNight(root, "2026-10-19")).toBeUndefined();
    expect(hookCalls).toEqual([]);
  });

  it("a failed sender check on Vrbo's address changes nothing", async () => {
    const { desk, root } = await opened();
    const reply = ok(await read(desk, { ...vrbo("instant-booking"), authentication: GMAIL_FAIL("messages.homeaway.com") }, { thisListing: true }));
    expect(reply).toMatchObject({ outcome: "refused", reason: "failed-authentication" });
    expect(stayForNight(root, "2026-10-19")).toBeUndefined();
    expect(readBookingEmails(root).at(-1)?.body).toBeUndefined();
  });

  it("an email whose subject only looks like an instant booking, or whose dates disagree, isn't read", async () => {
    const { desk, root } = await opened();
    const email = vrbo("instant-booking");
    const disagrees = { ...email, subject: email.subject.replace("Oct 18 through 22", "Oct 18 through 25"), messageId: "<vrbo-disagrees@example.test>" };
    // Not read by the reader, so it falls to the Other path: nothing moves without the host's yes.
    expect(ok(await read(desk, disagrees, { thisListing: true }))).toMatchObject({ outcome: "refused", reason: "bad-fields" });
    expect(stayForNight(root, "2026-10-19")).toBeUndefined();
  });
});

describe("Vrbo's instant booking, with the Vrbo reader off", () => {
  it("waits on the host's yes, exactly as before", async () => {
    const { desk, root } = await opened(["booking-platforms"]);
    const extracted = { kind: "confirmed", reference: "HA-7QX2KD", checkIn: { date: "2026-10-18" }, checkout: { date: "2026-10-22" }, guests: { adults: 2, children: 1 } };
    const reply = ok(await read(desk, vrbo("instant-booking"), { extracted }));
    expect(reply).toMatchObject({ outcome: "awaiting-host", platform: "vrbo" });
    expect(stayForNight(root, "2026-10-19")).toBeUndefined();
    expect(readBookingEmails(root).at(-1)).not.toHaveProperty("readBy");
  });

  it("can't be turned on without Booking platforms", async () => {
    const { desk, root } = await opened(["vrbo-reader"]);
    // Booking platforms off: only Airbnb's reader runs, so a Vrbo email is not Airbnb's.
    expect(ok(await read(desk, vrbo("instant-booking"), { thisListing: true }))).toMatchObject({ outcome: "refused", reason: "not-airbnb" });
    expect(stayForNight(root, "2026-10-19")).toBeUndefined();
  });
});

describe("a guest's words from a booking sender change nothing and ask nothing", () => {
  for (const reader of [true, false]) {
    it(`a Vrbo inquiry from sender@messages.homeaway.com, with made-up fields (reader ${reader ? "on" : "off"})`, async () => {
      const { desk, root } = await opened(reader ? ["booking-platforms", "vrbo-reader"] : ["booking-platforms"]);
      for (const name of ["inquiry", "guest-name-subject"]) {
        const reply = ok(await read(desk, vrbo(name), { extracted: MADE_UP, thisListing: true }));
        expect(reply).toMatchObject({ outcome: "refused", reason: "guest-message" });
        expect(reply).not.toHaveProperty("confirmation");
      }
      expect(readBookingEmails(root).every((record) => record.body === undefined)).toBe(true);
      expect(waitingStays(root)).toEqual([]);
      expect(stayForNight(root, "2026-10-19")).toBeUndefined();
    });
  }

  it("a reply to an instant booking", async () => {
    const { desk, root } = await opened();
    const email = vrbo("instant-booking");
    expect(ok(await read(desk, { ...email, subject: `Re: ${email.subject}` }, { extracted: MADE_UP, thisListing: true }))).toMatchObject({ outcome: "refused", reason: "guest-message" });
    expect(stayForNight(root, "2026-10-19")).toBeUndefined();
  });

  it("a message relayed through Booking.com from noreply@booking.com", async () => {
    const { desk, root } = await opened(["booking-platforms"], [{ platform: "booking" }]);
    const extracted = { kind: "changed", reference: "4417203391", checkIn: { date: "2026-10-18" }, checkout: { date: "2026-10-25" } };
    const reply = ok(await read(desk, bookingCom("guest-message"), { extracted }));
    expect(reply).toMatchObject({ outcome: "refused", reason: "guest-message" });
    expect(reply).not.toHaveProperty("confirmation");
    expect(waitingStays(root)).toEqual([]);
  });
});

describe("Booking.com's new booking: the parts Booking.com wrote must agree", () => {
  const fields = { kind: "confirmed", reference: "4417203391", checkIn: { date: "2026-10-18" }, checkout: { date: "2026-10-22" }, guests: { adults: 2 } };

  it("asks the host when the fields are the subject's number and arrival day", async () => {
    const { desk } = await opened(["booking-platforms"], [{ platform: "booking" }]);
    expect(ok(await read(desk, bookingCom("new-booking"), { extracted: fields }))).toMatchObject({ outcome: "awaiting-host", platform: "booking" });
  });

  it("refuses another number, another arrival day, or a kind other than confirmed, naming the field", async () => {
    const { desk, root } = await opened(["booking-platforms"], [{ platform: "booking" }]);
    const email = bookingCom("new-booking");
    for (const [extracted, field] of [
      [{ ...fields, reference: "4417203392" }, "reference"],
      [{ ...fields, checkIn: { date: "2026-10-17" } }, "checkIn"],
      [{ ...fields, kind: "changed" }, "kind"],
    ] as const) {
      const reply = ok(await read(desk, email, { extracted }));
      expect(reply).toMatchObject({ outcome: "refused", reason: "bad-fields", field });
    }
    expect(waitingStays(root)).toEqual([]);
  });
});
