# Wayinn — Hotel Operating System

Cloud hotel software by **Wayne E Solutions** for independent and budget hotels (up to 50 rooms):
reservations, front desk, guest folios & GST invoices, restaurant POS + KOT, in-room QR guest portal,
housekeeping, maintenance, staff permissions, owner reports, rule-based alerts, and a multi-tenant
super-admin console.

```
backend/   Node 20 + Express 5 + PostgreSQL (plain SQL migrations, no ORM)
frontend/  React 18 + Vite + Tailwind — staff app, guest QR portal (/g/:token), booking page (/book/:slug), super admin (/platform)
deploy/    PM2 + nginx samples
```

## Quick start (local)

```bash
# 1. Database
createdb wayinn                       # or use a Neon database URL

# 2. API
cd backend
cp .env.example .env                  # set DATABASE_URL, JWT_SECRET
npm install
npm run migrate
npm run seed                          # plans, super admin, demo hotel, staff, rooms, menu
npm run demo-data                     # optional: a realistic "today" (guests in house, orders, tasks)
npm run dev                           # http://localhost:4000

# 3. Frontend
cd ../frontend
npm install
npm run dev                           # http://localhost:5173 (proxies /api → :4000)
```

Demo logins (password `Wayinn@123`):

| Who | Email |
|---|---|
| Super admin (`/platform`) | admin@wayinn.app |
| Owner | owner@demo-hotel.in |
| Front desk (reception, billing, POS, housekeeping, maintenance) | frontdesk@demo-hotel.in (fresh seed). On the live demo server this login is `reception@demo-hotel.in` |
| Kitchen | kitchen@demo-hotel.in |

Before a client demo, remove leftover test data (test guests/bookings created by e2e runs) from the demo hotel. Take a database backup first, then:

```bash
cd backend
npm run cleanup-demo            # dry run: lists what would be removed
npm run cleanup-demo -- --apply # actually removes it
```

Tests (end-to-end against a real database, after migrate + seed): `cd backend && npm test`

> ⚠️ Run tests and `demo-data` only against a local/dev database — they create test hotels and reset the demo hotel's live stays. Never point them at production.

## How the important parts work

- **Multi-tenant**: every table carries `hotel_id`; the hotel is derived from the logged-in user on every request, never from the client. Suspended/cancelled subscriptions get HTTP 402.
- **No double booking**: a Postgres exclusion constraint (`stays_no_overlap`) makes it impossible to store two live stays in the same room on overlapping nights, even under concurrent requests. Unassigned bookings still consume room-type inventory, so a type cannot be oversold.
- **Money** is stored as integer paise. Financial records are append-only: discounts are negative lines, voids/refunds are flagged with who/why — nothing is silently overwritten. Every sensitive action writes to `audit_logs`.
- **Room charges** post per night (on check-in, by the automatic night audit every 30 min, and at checkout), guarded by a unique index so a night can never be charged twice. Early departure voids unused nights.
- **GST**: room slabs (default ≤ ₹7,500 → 5%, above → 18%), food 5%, services 18% — all configurable per hotel in Setup. Invoices show SAC codes and CGST/SGST or IGST split. Have the hotel's accountant confirm settings.
- **Guest QR portal**: each room has a secret QR token. Anyone with the QR sees only the menu and can raise service requests while the room is occupied. Food can be ordered with just the QR, but only while a guest is checked in to that room — an empty room's QR cannot order. The order goes straight to the kitchen (ticket prints on its own) and onto the room bill; the front desk only sees a notice. Seeing the bill and order history requires the check-in PIN or last 4 digits of the booking phone; that session dies at checkout. Hotels that want staff to accept QR orders first can switch that on in Setup.
- **Roles**: three — **Owner** (everything), **Front desk** (reservations, check-in/out, billing, POS, housekeeping, maintenance, guest requests) and **Kitchen** (one screen: incoming tickets and a *Delivered* button). The owner can grant or revoke any of ~38 permissions per person (refunds, voids, rate overrides, discounts are owner-only by default). Give each person their own login so the activity log shows who did what.
- **Kitchen**: new tickets print automatically. Two ways: **direct** to a USB / serial / Bluetooth thermal printer (Kitchen screen → Printer → Connect; Chrome or Edge, ESC/POS, 58 or 80 mm, no dialog), or **browser print** (start Chrome with `--kiosk-printing` and the thermal printer as default to skip the dialog). On Windows the printer's own driver holds the USB port, so use the serial/Bluetooth option or browser print there. The kitchen cannot cancel: if an order can't be made they tell the front desk, who cancels the order or removes the item, which also takes the charge off the room bill and shows a *cancelled — stop* notice in the kitchen.
- **Alerts** (advisory, humans decide): overdue housekeeping, rooms not ready for arrivals, stuck/unbilled orders, missing room charges, overstays, unpaid checkouts, unusual discounts, repeated voids/refunds/cancellations.
- **Guest ID documents on WhatsApp** and **housekeeping / maintenance on WhatsApp**: see "WhatsApp: guest documents and staff replies" below.
- **Messages (WhatsApp / SMS / email)**: see "Messages, payments and OTAs" below.
- **Owner on WhatsApp**: live alerts, morning / day-end reports and owner commands — see "Owner on WhatsApp" below and `docs/HANDOVER-owner-whatsapp.md`.

## Rates, Rate Guard and Google Hotels

**Rate calendar** (Rates → Rate calendar, owner: `rates.manage`). Every room type can have its own rate, minimum stay (on arrival) and stop-sell per date; a date without a row uses the base rate. The front desk, the booking page (`/book/:slug`), the channel-manager API (`GET /channel/v1/availability` and `/channel/v1/rates` now return `rate_paise`, `min_stay`, `stop_sell` per night), iCal (stop-sell nights are blocked) and Google all read it. A booking keeps its night-by-night rates in `stays.nightly_rates`; the night audit bills each night at its own rate and GST slab. Extending a stay keeps the agreed nights and prices only the new ones. Every change goes to `rate_changes` (Rates → History) and the latest change of a day can be undone.

**Rate Guard** (paid add-on: super admin → *Rate Guard & Google* → tick the hotel). Watches OTA prices for the hotel on Google Hotels and suggests a direct rate:

`cheapest matching OTA price before GST × (1 − 5%)` → rounded to ₹…49/₹…99 → kept between the room type's floor and ceiling.

- Data source is pluggable (`backend/src/lib/rateguard/providers/`): `serpapi` (needs `SERPAPI_KEY`), `manual` (owner types OTA prices) and `mock` (demo, hidden in production unless `RATE_GUARD_ALLOW_MOCK=true`). A new provider is one file with `search()` and `fetchOffers()`.
- Schedule (per hotel, editable): next 7 days every 3 hours, the rest of 30 days once a day. The scheduler runs inside the API every `RATE_GUARD_TICK_MIN` (10) minutes; `RATE_GUARD_JOBS=false` turns it off.
- Room mapping: which OTA room names match each room type (empty = the cheapest room, except rooms that match another type), meal plan, refundable.
- Approve mode: WhatsApp alert to the owner's numbers; reply `YES K7P2` / `NO K7P2` (also `haan`, `ok`, `nahi`, `skip`) or `YES ALL`. Only the numbers set in Rate Guard can approve. More suggestions than "separate messages up to" in one check → one summary message. Approvals also work on the dashboard.
- Auto mode: a change within ±15% (editable) of the day's starting rate is applied straight away and logged; bigger changes wait for approval.
- Monthly report (Rates → History): direct vs OTA bookings and the OTA commission saved.

The WhatsApp templates `rate_alert` and `rate_alert_summary` are created by Wayinn with the others (see *WhatsApp templates* below).

**Google Hotels** (comes with the add-on). Wayne E Solutions is the connectivity partner with one Hotel Center account; each hotel gets a permanent Hotel ID `WAYINN<id>`.

| Env | What |
|---|---|
| `GOOGLE_HOTEL_PARTNER_KEY` | Partner key from Hotel Center → Account settings. Without it nothing is sent (dry run). |
| `GOOGLE_FEED_TOKEN` | Secret in the hotel list feed URL: `https://<domain>/api/google/hotel-list.xml?token=…` (Hotel Center → Hotel list pull). |
| `GOOGLE_SYNC_MIN` | Full sync interval, default 10 minutes. |

- Hotel Center → Landing pages: `https://<domain>/api/google/landing?hotel=(PARTNER-HOTEL-ID)&checkin=(CHECKINYEAR)-(CHECKINMONTH)-(CHECKINDAY)&nights=(LENGTH)&room=(PARTNER-ROOM-ID)`. It redirects to the booking page with dates and room chosen; those bookings get source **Google Hotels**.
- Hotel Center → push IP allowlist: add the API server's public IP (ARI pushes are authenticated by IP).
- Messages: Transaction (property data: room types + one `BAR` package) to `/property_data`, then `OTA_HotelRateAmountNotifRQ`, `OTA_HotelAvailNotifRQ` (stop-sell, min stay) and `OTA_HotelInvCountNotifRQ` (rooms left). Only changes are sent (`google_ari_state`); a rate change goes out within a minute, bookings within 10 minutes.
- Per hotel the owner fills in Rates → Google Hotels (map location, PIN code, cancellation terms) and ticks *Show my hotel on Google*. The super admin moves it draft → testing (Google's pre-launch price checks) → live, or paused.

## OTA rate sync (Rates → OTA sync)

One rate in Wayinn goes to every OTA. Wayinn talks to one channel manager (Channex, white label, Wayne E Solutions' account); the channel manager talks to MakeMyTrip, Goibibo, Booking.com, Agoda, Expedia… through their official APIs. No OTA extranet is ever logged into by Wayinn.

- **Out** (per linked room type and night, next 365 days): rate before GST, minimum stay on arrival and stop-sell → `POST /restrictions`; rooms left → `POST /availability`. Only changes are sent (`ota_sync_state`). A rate change (rate calendar or Rate Guard) goes out within a minute, everything else every `OTA_SYNC_MIN` minutes (default 5). Amounts go as rupee strings ("2949.00").
- **In**: OTA bookings (new / modified / cancelled) are fetched every minute from `/booking_revisions/feed`, saved as Wayinn bookings (source makemytrip, booking_com… or channel_manager), then acknowledged. Prepaid OTA bookings get a deposit so the desk does not collect again. A booking is never dropped: if no room is free it is saved as **OVERBOOKED** and the owner gets a WhatsApp. A revision for a room type that is not linked stays in the feed ("waiting") until the room is linked.
- **Update by hand** sites (free, no channel manager): each site in *Where you sell* can be *Update by hand*. When a rate, minimum stay or stop-sell changes in Wayinn (next 60 days), Wayinn writes a to-do per such site (room, dates, new rate), shows it at the top of Rates → OTA sync with an *Open extranet* button and a copy button, and WhatsApps the owner (`ota_update_todo`, at most every 10 minutes). The owner can also send **OTA** on WhatsApp to get the list. The hotel logs in on the OTA itself; Wayinn never holds OTA passwords. The first save takes today's rates as what each site already shows (no to-dos).
- **Watch only** sites: OYO and Treebo set the hotel's price in their own partner apps, so Wayinn never changes it there. Rate Guard watches their price on Google; when it is below the lowest room minimum (Rate Guard floor), the owner gets one WhatsApp per site and date (`ota_watch_low`).
- Setup: the super admin enters the hotel's Channex property id in Platform → OTA sync (only there: a hotel can never link itself to another hotel's property, and one property id belongs to one hotel). Then on the hotel's Rates → OTA sync (support login is fine) *Load rooms from channel manager*, link each room type to its room type + rate plan, tick *Send my rates to the OTAs*. The super admin then sets the hotel **live**. Needs the Rate Guard add-on.
- Env: `CHANNEX_API_KEY` (without it nothing is sent), `CHANNEX_API_BASE` (default = Channex **staging**; set the production base for real hotels), `OTA_SYNC_MIN`, `OTA_BOOKINGS_SEC`, `OTA_SYNC_JOBS=false` (emergency off). New WhatsApp templates: `ota_watch_low`, `ota_booking_attention` (*Create missing templates*).

## Deploy (EC2, same pattern as our other products)

```bash
cd backend && npm ci && npm run migrate && pm2 start ../deploy/ecosystem.config.cjs
cd ../frontend && npm ci && npm run build && sudo cp -r dist/. /var/www/wayinn/
# nginx: see deploy/nginx.conf, then certbot for HTTPS
```
Set `PUBLIC_APP_URL` to the public frontend URL (used inside room QR codes) and `DATABASE_SSL=true` for Neon.

## Messages, payments and OTAs

**WhatsApp: shared Wayinn number or the hotel's own.** The super admin sets up Wayne E Solutions' own verified number once in `/platform` → **WhatsApp** (phone number ID, WhatsApp Business Account ID, permanent System User token, webhook verify token, app secret; stored in `platform_integrations`). Every hotel without its own number sends from it — no Meta verification per hotel; the hotel's name is in every template. Webhook for the shared number: `/api/webhooks/whatsapp/shared`; a reply (DONE 101, an ID photo, YES K7P2) goes to the hotel that last messaged that person on the shared number. A hotel that wants messages from its own name connects its own number: the owner in **Setup → Messages & payments → WhatsApp → Connect my own number**, or the super admin in `/platform` → Hotels → *WhatsApp* badge / Edit → *Hotel's own keys*. The super admin can switch the shared number off per hotel there.

MSG91, SMTP and Razorpay are always the hotel's own; the super admin adds them in `/platform` → hotel → *Hotel's own keys* (secrets in `hotel_integrations`, shown back only as `••••last4`). The owner switches things on in **Setup → Messages & payments** and **Setup → Online channels**.

**WhatsApp / SMS / email.** Messages are queued in `notifications_outbox` and sent by the outbox worker, which runs inside the API every 30 s (`OUTBOX_IN_API=false` to turn that off and run `npm run outbox -- --watch` as its own PM2 process; `npm run outbox` does one pass). Temporary errors are retried 5 times (1, 5, 30, 120, 360 min); errors that cannot get better (template not approved, bad number) fail at once. The owner sees every message and its status in Setup → Messages & payments.

**WhatsApp templates are created by Wayinn.** Press *Create missing templates* (Platform → WhatsApp for the shared number; Setup → Messages & payments, or Platform → hotel, for a hotel's own number). Wayinn posts every template in `backend/src/lib/messages.js` to the WhatsApp Business Account as **Utility**, language from the settings (default `en`), with sample values; Meta usually approves in minutes. *Check status* shows approved / pending / rejected per template. The token needs the `whatsapp_business_management` permission. Every template keeps Meta's rules (no `{{n}}` at the start or end, each used once and in order) — a test checks this.

For SMS (MSG91 Flow), register the same texts as DLT templates with variables `##var1##`, `##var2##`… and paste each flow/template id in the super-admin form.

**Checkout alert.** Housekeeping and maintenance have no login. The owner enters their mobile numbers (Setup → Messages & payments); on every checkout each number gets `room_checkout_alert` with the room, whether a guest arrives in it today, and how many maintenance issues are open on it. The cleaning task in Housekeeping is created as before.

**Razorpay advance.** Setup → Messages & payments → *Advance payment*: off, first night, a percentage, or the full stay (room + GST). The booking page then opens Razorpay Checkout; the payment is verified by signature, the advance is added to the bill (method *online*, reference = Razorpay payment id) and the booking is **confirmed automatically** if rooms are still free (otherwise it stays a request with a note to call the guest). Add the webhook shown in the super-admin form to the hotel's Razorpay dashboard (events `payment.captured`, `order.paid`) so a guest who closes the page after paying is still recorded. Refunds are still done in Razorpay's dashboard and recorded on the bill by the front desk.

**OTAs (MakeMyTrip, Goibibo, OYO, Booking.com, Agoda, Airbnb, Expedia).** These sites only connect through approved channel managers (STAAH, eZee, AxisRooms, RateGain…). The hotel signs up with one; the channel manager calls the API below with the key from Setup → Online channels. For sites that accept a calendar link (Airbnb, Booking.com), Setup → Online channels also gives one iCal link per room type with the sold-out nights.

### Channel-manager API

Base: `https://<your domain>/api/channel/v1`, header `x-api-key: wyn_…`. Money is in paise, dates `YYYY-MM-DD`. Limit 120 calls/minute.

| Call | What it does |
|---|---|
| `GET /room-types` | Room types with id, occupancy, base rate, number of rooms |
| `GET /availability?from=&to=` | Rooms free per room type for each night (max 90 nights) |
| `POST /bookings` | New booking: `{ channel, external_ref, guest: {full_name, phone, email}, rooms: [{room_type_id, adults, children, nightly_rate_paise}], check_in_date, check_out_date, paid_to_ota_paise, special_requests }`. `channel` is one of `makemytrip, goibibo, oyo, booking_com, agoda, airbnb, expedia, channel_manager`. Sending the same `channel` + `external_ref` again returns the existing booking (`duplicate: true`). 409 if the rooms are no longer free. |
| `PATCH /bookings/:channel/:external_ref` | Change dates `{ check_in_date, check_out_date }` (before check-in only) |
| `POST /bookings/:channel/:external_ref/cancel` | Cancel `{ reason }` (before check-in only; repeat calls are fine) |
| `GET /bookings/:channel/:external_ref` | Read one booking |

OTA bookings show in Wayinn with the OTA's name as the source and the OTA reference on the booking. A prepaid amount is recorded as an online payment so the desk does not collect it again.

## WhatsApp: guest documents and staff replies

The hotel's own WhatsApp number (the same one used for sending) also *receives*. Meta calls our webhook, `https://<your domain>/api/webhooks/whatsapp/<hotel id>`, for every incoming message. Each delivery is checked against the hotel's Meta **app secret** (`x-hub-signature-256`); unsigned calls are rejected.

**Setup (super admin, `/platform` → hotel → Hotel's own keys):** add the *Webhook verify token* (any secret text) and the *Meta app secret*. Then in the hotel's Meta app → WhatsApp → Configuration: callback URL = the URL shown there, verify token = the same text, subscribe to **messages**. Templates: *Create missing templates* (see above).

**Guest ID at check-in.**
- Front desk clicks **Ask on WhatsApp** (guest profile or booking) → guest gets `checkin_documents_request` and replies with a photo / PDF of Aadhaar, passport, driving licence… (JPG, PNG, WebP or PDF, up to 10 MB).
- The file is saved in the database (`guest_documents`) and matched to the guest by phone number (last 10 digits; a guest staying now or arriving soon wins). It shows under **ID documents** on the guest profile and booking. The guest gets a thank-you reply.
- A number we cannot match lands in the **WhatsApp documents to match** box on the Front desk page; staff search the guest and save it on them.
- The desk can also scan / upload a file directly (**Upload / scan**). Viewing a file, uploading, matching and deleting are all in the activity log; files are never cached and only roles with *guests.manage* can open them.

**Housekeeping and maintenance.** They keep no login; the owner lists each person's WhatsApp number and team in **Setup → Messages & payments → Housekeeping & maintenance on WhatsApp**.
- New housekeeping task → `hk_task_alert` to the housekeeping numbers: "…Reply DONE 101 when finished". New maintenance request → `maintenance_alert` to the maintenance numbers: "…Reply FIXED 12 when resolved".
- A reply from a listed number closes the task in the app (room goes to *ready*, or *cleaning* + an inspection task if the hotel requires inspection) and is logged as done on WhatsApp by that person. Numbers that are not listed, or the wrong team, cannot close anything.
- Checkout alerts keep working as before. A hotel that lists nobody falls back to the general staff alert numbers.
- Staff who do have a login keep using the Housekeeping / Maintenance screens; both routes update the same tasks, so the front desk board is always current.

## Owner on WhatsApp

Setup → Messages & payments → **Owner on WhatsApp** (up to 5 owner numbers). Code: `backend/src/lib/owner.js`.

- **Live alerts**, each with its own on/off: new booking (guest, dates, room type, amount, advance, source desk / OTA / website), check-in (room, nights, advance or not), check-out (bill total, paid, balance), cancel / no-show, payment received, big discount (≥ the hotel's `discount_alert_pct`, default 20%), bill line or payment voided, refund, high / urgent maintenance.
  Alerts are read from `audit_logs` every 30 s (`OWNER_ALERTS_TICK_SEC`), so every path (front desk, booking page, channel manager, WhatsApp) is covered and a rolled-back action never alerts. `owner_alert_log` makes each alert go out once even with several API processes. Only events after the owner numbers were saved, and from the last 15 minutes, are sent.
- **Reports**: morning (default 08:00) and day-end (default 22:00), times in Setup, hotel timezone. Sent once a day, up to 2 hours late if the server was down at that time. "Send … now" buttons for testing.
- **Commands**: the owner sends `STATUS`, `ROOMS`, `HK`, `MAINT`, `KITCHEN`, `TODAY`, `CASH` (or `HELP`) to the hotel's WhatsApp number and gets an instant reply. Only the owner numbers get answers. On the shared Wayinn number the reply goes to the hotel that last messaged that owner; if Wayinn never messaged them yet, to the hotel that lists the number as an owner (or staff) number in Setup.
- Alerts and reports are WhatsApp templates (`owner_*`): on a hotel's own number press **Create missing templates** once and wait for Meta's approval. Command replies are free text (allowed because the owner just wrote).
- Set `OWNER_ALERT_JOBS=false` on extra API instances if you want only one to run these jobs (safe either way).

## What's in / what's next

**In:** PMS (rooms, rates, calendar, walk-ins, reservations, groups, check-in/out, early/late, room moves, cancellations, no-shows, deposits, refunds), guest profiles, folios & GST invoices, split/partial payments, restaurant POS (dine-in/takeaway/room service, variants, add-ons, stations, KOT print, complimentary, discounts), kitchen display with direct ESC/POS printing, QR guest portal, housekeeping & maintenance & lost-and-found, checkout alerts to staff phones, WhatsApp guest-ID capture, WhatsApp task alerts and DONE / FIXED replies for housekeeping and maintenance, staff & permissions, shift handover, owner dashboard & CSV reports, alerts & daily summary, WhatsApp / SMS / email messages, direct-booking page with Razorpay advance, channel-manager API and iCal links for OTAs, super-admin (onboarding, plans, limits, per-hotel keys, support login, data export).

**Not built yet:** AI replies to guest enquiries, CSV import tools, offline mode, network (LAN / Wi-Fi) printers from the kitchen screen, iCal *import* (reading other sites' calendars), automatic refunds through Razorpay. Rates and room counts are not pushed to OTAs: the channel manager reads them from the API.

### Assigning housekeeping and maintenance work

Housekeeping and maintenance people are added in **Setup → Messages & payments → Housekeeping & maintenance on WhatsApp** (name, WhatsApp number, team). They have no login. On the Housekeeping page the *Assign* list shows the housekeeping team (Maintenance shows the maintenance team); the assigned person gets the task on WhatsApp and closes it by replying `DONE 101` / `FIXED 12`. An unassigned new task goes to the whole team.

### Bills paid after checkout

The owner can check a guest out with a balance (checkout → allow balance). The bill stays open and shows "Guest has checked out with ₹X still due". **Mark paid & close bill** records one payment for the whole balance (cash, UPI…, reference, note such as "paid to owner") and issues the final invoice, which closes the bill. Billing lists such bills with a *Mark paid & close* link.
