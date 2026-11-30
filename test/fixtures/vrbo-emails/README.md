# Made-up Vrbo emails (#263)

Every name, phone, reservation ID, property number and amount here is made up.
Only the layout is real. Where each layout came from is in
`docs/superpowers/specs/2026-11-29-vrbo-bookingcom-readers-design.md`.

- `instant-booking.txt`: the host's copy of an instant booking, laid out as the
  2019 email shows it (each label, then its value).
- `instant-booking-colons.txt`: the same email as plain text the way a 2020
  parser reads it (`Dates:` with the value on the next, indented line).
- `inquiry.txt`: a guest's inquiry. Vrbo sends it from the same address as its
  bookings, with the guest's name as the display name. Its body copies a
  booking's lines, to prove they're never read.
- `guest-name-subject.txt`: an inquiry whose guest named themself like an
  instant booking's subject.
