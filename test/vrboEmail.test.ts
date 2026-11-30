import { describe, expect, it } from "vitest";
import { fromVrbo, parseVrboEmail, vrboGuestSubject } from "../src/hub/vrboEmail";
import { sampleEmail } from "./airbnbEmails";

/**
 * Vrbo's instant-booking email, the host's copy (#263). Made-up emails in the layouts real ones use
 * (see test/fixtures/vrbo-emails/README.md): no real name, phone or code.
 */

const NOW = new Date("2026-10-14T15:00:00.000Z");
const vrbo = (name: string) => sampleEmail(name, "2026-10-14T15:00:00.000Z", "test/fixtures/vrbo-emails");

describe("parseVrboEmail", () => {
  it("reads an instant booking laid out label by label", () => {
    expect(parseVrboEmail(vrbo("instant-booking"), NOW)).toEqual({
      ok: true,
      parsed: {
        kind: "confirmed",
        platform: "vrbo",
        confirmationCode: "HA-7QX2KD",
        listing: "Vrbo #4417203",
        checkIn: { date: "2026-10-18" },
        checkout: { date: "2026-10-22" },
        guests: { adults: 2, children: 1, infants: 0, total: 3 },
      },
    });
  });

  it("reads the plain-text layout with colons, and a pet", () => {
    const read = parseVrboEmail(vrbo("instant-booking-colons"), NOW);
    expect(read).toMatchObject({ ok: true, parsed: { confirmationCode: "HA-7QX2KD", checkIn: { date: "2026-10-18" }, checkout: { date: "2026-10-22" }, guests: { adults: 3, total: 3, pets: 1 } } });
  });

  it("gives no times: Vrbo's email has none", () => {
    const read = parseVrboEmail(vrbo("instant-booking"), NOW);
    expect(read.ok && (read.parsed.checkIn?.time ?? read.parsed.checkout?.time)).toBeFalsy();
  });

  it("reads a stay over New Year", () => {
    const email = vrbo("instant-booking");
    const read = parseVrboEmail(
      {
        ...email,
        subject: "Instant Booking from Jamie Testguest: Dec 30 through Jan 2 - Vrbo #4417203",
        body: email.body
          .replace("Oct 18-22, 2026, 4 nights", "Dec 30, 2026 - Jan 2, 2027, 3 nights")
          .replace("arrival on Oct 18, 2026 and departure on Oct 22, 2026", "arrival on Dec 30, 2026 and departure on Jan 2, 2027"),
      },
      NOW,
    );
    expect(read).toMatchObject({ ok: true, parsed: { checkIn: { date: "2026-12-30" }, checkout: { date: "2027-01-02" } } });
  });

  it("reads Vrbo's newer sender, and only Vrbo's own two addresses", () => {
    const email = vrbo("instant-booking");
    expect(parseVrboEmail({ ...email, from: "Vrbo <no-reply@vrbo.com>" }, NOW).ok).toBe(true);
    expect(parseVrboEmail({ ...email, from: "Vrbo <guest-7x2q@messages.homeaway.com>" }, NOW)).toEqual({ ok: false, reason: "not-vrbo" });
    expect(parseVrboEmail({ ...email, from: '"sender@messages.homeaway.com" <someone@example.test>' }, NOW)).toEqual({ ok: false, reason: "not-vrbo" });
    expect(fromVrbo("sender@messages.homeaway.com")).toBe(true);
  });

  it("never reads a guest's inquiry, though it comes from the booking address", () => {
    expect(parseVrboEmail(vrbo("inquiry"), NOW)).toEqual({ ok: false, reason: "guest-message" });
    expect(parseVrboEmail(vrbo("guest-name-subject"), NOW)).toEqual({ ok: false, reason: "guest-message" });
  });

  it("never reads a reply, a forward or a message, whatever the body says", () => {
    const email = vrbo("instant-booking");
    for (const subject of [`Re: ${email.subject}`, `Fwd: ${email.subject}`, "Jamie sent you a message", "New message from Jamie Testguest"]) {
      expect(parseVrboEmail({ ...email, subject }, NOW)).toEqual({ ok: false, reason: "guest-message" });
    }
  });

  it("reads the subject from its end, so a guest's name can't carry other dates", () => {
    const email = vrbo("instant-booking");
    const read = parseVrboEmail({ ...email, subject: "Instant Booking from Jo: Nov 1 through 9 - Vrbo #4417203: Oct 18 through 22 - Vrbo #4417203" }, NOW);
    expect(read).toMatchObject({ ok: true, parsed: { checkIn: { date: "2026-10-18" }, checkout: { date: "2026-10-22" } } });
  });

  it("refuses when the subject, the Dates line or the arrival sentence disagree", () => {
    const email = vrbo("instant-booking");
    expect(parseVrboEmail({ ...email, subject: email.subject.replace("Oct 18 through 22", "Oct 18 through 25") }, NOW)).toEqual({ ok: false, reason: "dates-disagree" });
    expect(parseVrboEmail({ ...email, body: email.body.replace("departure on Oct 22, 2026", "departure on Oct 24, 2026") }, NOW)).toEqual({ ok: false, reason: "dates-disagree" });
    expect(parseVrboEmail({ ...email, body: email.body.replace("4 nights", "6 nights") }, NOW)).toEqual({ ok: false, reason: "dates-disagree" });
  });

  it("refuses an email with no confirmed line, no HA- reservation ID, or no dates", () => {
    const email = vrbo("instant-booking");
    expect(parseVrboEmail({ ...email, body: email.body.replace("Your booking is confirmed", "Your booking request") }, NOW)).toEqual({ ok: false, reason: "not-a-reservation" });
    expect(parseVrboEmail({ ...email, body: email.body.replace("HA-7QX2KD", "7QX2KD") }, NOW)).toEqual({ ok: false, reason: "no-code" });
    expect(parseVrboEmail({ ...email, body: email.body.replace("Oct 18-22, 2026, 4 nights", "See your calendar") }, NOW)).toEqual({ ok: false, reason: "no-dates" });
  });

  it("refuses another property's number in the body, and any other Vrbo subject", () => {
    const email = vrbo("instant-booking");
    expect(parseVrboEmail({ ...email, body: email.body.replace("#4417203", "#9999999") }, NOW)).toEqual({ ok: false, reason: "not-a-reservation" });
    expect(parseVrboEmail({ ...email, subject: "Reservation cancelled: HA-7QX2KD" }, NOW)).toEqual({ ok: false, reason: "not-a-reservation" });
  });

  it("knows a guest's subject from a booking's", () => {
    expect(vrboGuestSubject("Inquiry from Jamie: Oct 18 through 22 - Vrbo #4417203")).toBe(true);
    expect(vrboGuestSubject("Re: Inquiry for Vrbo Property 4417203 - Oct 18, 2026 - Oct 22, 2026")).toBe(true);
    expect(vrboGuestSubject("Instant Booking from Jamie: Oct 18 through 22 - Vrbo #4417203")).toBe(false);
  });
});
