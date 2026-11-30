import { describe, expect, it } from "vitest";
import { bookingComMessage, readBookingComNotice } from "../src/hub/bookingComEmail";
import { sampleEmail } from "./airbnbEmails";

/** What a Booking.com email proves on its own (#263). Made-up emails in the real layouts. */

const booking = (name: string) => sampleEmail(name, "2026-10-14T15:00:00.000Z", "test/fixtures/booking-com-emails");

describe("readBookingComNotice", () => {
  it("reads the number and the arrival day from a new booking's subject, US and UK order", () => {
    expect(readBookingComNotice(booking("new-booking").subject)).toEqual({ kind: "confirmed", reference: "4417203391", checkIn: "2026-10-18" });
    expect(readBookingComNotice("Booking.com - New booking! (4417203391, Sunday, 18 October 2026)")).toEqual({ kind: "confirmed", reference: "4417203391", checkIn: "2026-10-18" });
  });

  it("reads nothing from any other subject", () => {
    expect(readBookingComNotice("Re: Booking.com - New booking! (4417203391, Sunday, October 18, 2026)")).toBeUndefined();
    expect(readBookingComNotice(booking("guest-message").subject)).toBeUndefined();
    expect(readBookingComNotice("Booking.com - New booking! (4417203391, Sunday, February 30, 2026)")).toBeUndefined();
    expect(readBookingComNotice("Booking.com - New booking! (44172, Sunday, October 18, 2026)")).toBeUndefined();
  });
});

describe("bookingComMessage", () => {
  it("knows a relayed message by its subject or its display name", () => {
    const message = booking("guest-message");
    expect(bookingComMessage(message.from, message.subject)).toBe(true);
    expect(bookingComMessage('"Jamie through Booking.com" <noreply@booking.com>', "Booking.com - New booking! (4417203391, Sunday, October 18, 2026)")).toBe(true);
    const notice = booking("new-booking");
    expect(bookingComMessage(notice.from, notice.subject)).toBe(false);
  });
});
