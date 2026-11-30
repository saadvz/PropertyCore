# Package arrivals: carrier notices from the host's email

Date: 2026-11-29. Status: built on the recommended approach while the host is away; for Saad's review.
Issue: saadvz/PropertyCore#241 ("Expected deliveries come from … carrier notices in the host's email, when
the host's agent can read it"). Builds on #257 (expected deliveries and the bring-it-in visit), #267 (camera
confirmation), #273 (bring-in codes), #277 (not seen by 9 PM through the Alerts routine) and the sender rules
of the booking-email reader (#263, #269).

## Why

Supply Core knows only what it ordered. The host's inbox knows about every package on its way to the
property: the ones Supply Core ordered, and the ones the host or a guest ordered somewhere else. Carrier
emails also say when a package is out for delivery, when it was dropped and where, and when a delivery
failed. Each of those is what package arrivals already acts on.

## What it does

`read_carrier_email` (shared service, behind the account's new **Carrier emails** switch, which needs
**Package arrivals** on too; both off by default). The host's agent passes one email exactly as received:
`from`, `subject`, plain-text `body`, `messageId`, `receivedAt` and, when the mail connector shows it, the
topmost `Authentication-Results` header.

- **Senders.** Only these exact addresses are read, as the booking-email reader reads only the exact saved
  sender: `mcinfo@ups.com`, `pkginfo@ups.com` (UPS), `TrackingUpdates@fedex.com` (FedEx),
  `auto-reply@usps.com` (USPS), `shipment-tracking@amazon.com`, `order-update@amazon.com` (Amazon). A display
  name never counts. A forward (a `Fwd:` subject or a quoted "Forwarded message") is refused. When the header
  is passed and the host's mailbox provider says the sender check failed, the email is refused. Every refusal
  changes nothing.
- **What's read.** The carrier, the tracking number (Amazon: the order number, since its emails show no
  tracking number), where it stands (shipped, out for delivery, delivered, delayed, a missed delivery, a
  return), the expected day, the delivered time and place, the shipper, order and reference numbers, and the
  ship-to street, town and ZIP. The body is never stored.
- **Is it for this property?** A different ZIP, street or town is refused as another address, likely the
  host's own home, even if the host says otherwise. A matching ZIP or street is this property. A notice that
  shows only the town, or no address, asks the host (`awaiting-host` with a question); the agent calls again
  with `thisProperty: true` only after the host's yes. Once a package is known, later notices for the same
  tracking number need no question.
- **A Supply Core order.** A notice that shows a placed order's `orderNumber` is that order's delivery: the
  carrier's newest expected day replaces the order's in package arrivals' lists (never written back to
  `supply.json`), and a delivered notice marks it seen. The reply asks the agent to call Supply Core's
  `mark_delivered` too.
- **Its own delivery.** Any other package is an expected delivery of its own, with orderId
  `<carrier>:<tracking>` (like `ups:1Z999AA10123456784`) and the shipper, or the carrier, as its store. It goes
  through everything a Supply Core delivery does: `check_packages` lists it with its carrier and status,
  it's flagged when nothing confirmed it by 9 PM on its day (the Alerts routine where Cleaner Core or Fixer
  Core runs), the bring-in visit, bring-in codes on connected locks, camera sightings, and the hours log rows.
- **Delivered** marks the drop seen by tracking, at the carrier's local time, never later than the email
  arrived. A camera sighting still replaces it. A saved default bring-in person is planned at once, as with
  `mark_package_seen`.
- **A missed delivery or a return** gives one `tell` line for the host, without the tracking number.
- **Order.** An older notice read after a newer one doesn't move the status back, and a delivered package
  stays delivered unless the carrier says it's going back. The same Message-ID read twice changes nothing.
- **Several properties.** Without `property`, the email goes to the one property running Supply Core that
  already has the package, else the one whose street or ZIP it shows. Otherwise the host names it.

## Record

`packages.json` gets `notices`, by delivery id: carrier, tracking, first and last notice times, status,
expected day, delivered time, where it was left, shipper, the linked Supply Core order, whether a problem was
told, and the last 20 Message-IDs. Arrivals of a notice's own delivery are keyed `email:<carrier>:<tracking>`.

## Where the formats come from

The fixtures in `test/fixtures/carrier-emails/` are made up, in each carrier's real format:

- **UPS.** UPS's tracking support page lists `mcinfo@ups.com` and `pkginfo@ups.com` as its real senders
  (ups.com/us/en/support/tracking-support). Field labels ("Scheduled Delivery Date", "Delivered On", "Left At",
  "Ship To", "Shipper", "Reference Number(s)") follow UPS My Choice and Quantum View notices.
  `1Z999AA10123456784` is UPS's own published sample number.
- **FedEx.** Public court and agency records reproduce FedEx tracking emails from
  `TrackingUpdates@fedex.com`, including the "Sorry we missed you" / "We tried to deliver your shipment" notice
  with "Tracking ID", "To CITY, ST, US", "Ship date" and "Scheduled delivery" (a 2025 US Supreme Court docket
  declaration, 25-507; a 2016 Pennsylvania DEP filing).
- **USPS.** Public agency records reproduce USPS Tracking emails from `auto-reply@usps.com` with subjects like
  "USPS® Item Delivered, Front Door/Porch <tracking>", the "Tracking Number:" line and the
  "delivered … at 11:29 am on <date> in CITY, ST ZIP" sentence (Washington Department of Ecology, Tennessee
  TDEC and Indiana IDEM records).
- **Amazon.** Shipment emails from `shipment-tracking@amazon.com` ("Shipped:", "Arriving Friday",
  "Order # 112-…", "Ship to", "left near the front door or porch"), from widely shared examples. Amazon's
  wording changes often; the reader needs only the sender, the order number and the status words.
- **DHL** is left out: in the US most DHL eCommerce parcels are handed to USPS, which this reads. DHL Express
  can be added once there's a real sample of its notice.

## Calls to check

- A notice showing only the town asks the host. UPS and FedEx often show only the town, so the first notice
  for each package is a question; later ones aren't.
- With no time in a delivered notice, the drop is the email's own time on its day, else noon local.
- With `authentication` missing, the email is read (as Airbnb's are) and the reply says `senderChecked: false`.
- New copy for the design pass: the `awaiting-host` question, the two `tell` lines, the refusals, and the not-seen
  alert for a package with no Supply Core items ("A package from Sample Linens Co was expected at …").

## Not in this version

- Reading the inbox itself: the host's agent reads it with its own mail connector, as it does for booking emails.
- USPS Informed Delivery's daily digest, and DHL.
- Changing Supply Core's own order status from an email (the agent calls `mark_delivered`).
