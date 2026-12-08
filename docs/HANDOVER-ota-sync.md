# Handover: OTA rate sync

Branch `feature/ota-rate-sync`. Prepared 8 Dec 2026.

One rate change in Wayinn goes to every OTA the hotel sells on (MakeMyTrip, Goibibo, Booking.com, Agoda…), and OTA bookings come back into Wayinn. It works through a channel manager (Channex). OYO and Treebo set the hotel's price in their own apps, so Wayinn only watches them and alerts the owner.

---

## 1. What this release adds

| Part | Where | Needs outside setup? |
|---|---|---|
| **Rates out**: rate, minimum stay, stop-sell and rooms left go to the channel manager, which sends them to every connected OTA | Rates → OTA sync | Channex account + API key |
| **Bookings in**: OTA bookings, date changes and cancellations become Wayinn bookings | Same screen, "Bookings from the OTAs" | Same |
| **Watch only** sites (OYO, Treebo): WhatsApp to the owner when their price is below the room's minimum | Same screen, "Where you sell" | Rate Guard price checks (SerpApi) already running |
| Super admin: switch a hotel live / pause it | Platform → OTA sync | — |

Things that change for **every** hotel after deploy: nothing, until a hotel is linked and switched live. The channel-manager API (`/channel/v1/...`) behaves exactly as before.

---

## 2. One-time: the Channex account (Pankaj)

1. Open a Channex account for Wayne E Solutions (white-label / PMS partner). Ask Channex for:
   - the **production API base URL** (the docs only show staging: `https://staging.channex.io/api/v1`),
   - their **rate limits** for `/restrictions` and `/availability`,
   - which Indian OTAs they connect (MakeMyTrip / Goibibo, Booking.com, Agoda, Cleartrip, Yatra…).
2. Create an **API key** in Channex. It goes in `CHANNEX_API_KEY` on the server. Never paste it in chat or a doc.
3. Test first on **staging** (the default). Real OTAs never see staging rates.

---

## 3. Deploy steps (EC2, same as before)

```bash
pg_dump "$DATABASE_URL" -Fc -f wayinn-before-ota-sync-$(date +%F).dump   # backup first

cd /path/to/wayinn && git pull origin main
cd backend && npm ci && npm run migrate          # applies 015_ota_rate_sync.sql
pm2 restart wayinn-api --update-env
cd ../frontend && npm ci && npm run build && sudo cp -r dist/. /var/www/wayinn/
```

`npm run migrate` should print `applied 015_ota_rate_sync.sql`. It only adds new tables (`ota_sync`, `ota_sync_rooms`, `ota_sync_state`, `ota_sync_log`, `ota_booking_imports`, `ota_channels`, `ota_watch_alerts`).

### Environment variables (`backend/.env`)

| Variable | Notes |
|---|---|
| `CHANNEX_API_KEY` | Without it nothing is sent and no bookings are fetched. |
| `CHANNEX_API_BASE` | Default = Channex staging. Set the production URL from Channex for real hotels. |
| `OTA_SYNC_MIN` | Default 5. Full pass (bookings made in Wayinn change rooms left). Rate changes go within 1 minute anyway. |
| `OTA_BOOKINGS_SEC` | Default 60. How often OTA bookings are fetched. |
| `OTA_SYNC_JOBS` | Set `false` to stop everything (emergency off switch). |

Then: Platform → hotel → WhatsApp → **Create missing templates** (new: `ota_watch_low`, `ota_booking_attention`).

---

## 4. Putting one hotel live

1. Platform → Rate Guard & Google: the hotel's **Rate Guard add-on** must be on.
2. In Channex: create the hotel's property, its room types and one rate plan per room type, and connect the hotel's OTAs there (each OTA asks the hotel to approve the channel manager in its extranet).
3. Platform → **OTA sync** → paste the hotel's Channex **Property ID** in its row → Save. (Only the super admin can do this. One property id can belong to one hotel only.)
4. Support login as the hotel → **Rates → OTA sync**:
   - **Load rooms from channel manager**, link each Wayinn room type to its Channex room type + rate plan, Save,
   - under "Where you sell" keep MakeMyTrip, Booking.com… as **Auto update**; add OYO / Treebo if the hotel is on them (they are always **Watch only**), Save sites,
   - tick **Send my rates to the OTAs**, Save,
   - **What would be sent** shows how many nights will go out.
5. Platform → **OTA sync** → set the hotel to **live**. Within a minute the "Messages to the channel manager" table shows `Sent`.
6. Check one date in the Channex dashboard and on one OTA extranet: same rate as the Wayinn rate calendar (before GST).

---

## 5. Smoke test (5 minutes, staging)

1. Rates → Rate calendar: change one date's rate → within a minute OTA sync shows a new `Rates… Sent` line, and Channex shows the new rate for that date.
2. Make a test booking in the Channex staging booking tool → within a minute it appears under "Bookings from the OTAs" as **Saved** with a Wayinn booking number, and in Bookings.
3. Cancel it in Channex → the Wayinn booking becomes cancelled.

---

## 6. Things to know

- **Room counts and bookings go together.** "Send rooms left" can only be on when "Bring OTA bookings into Wayinn" is on; otherwise a room sold on an OTA would be opened again.
- **An OTA booking is never dropped.** If Wayinn has no free room, it is still saved, marked OVERBOOKED, and the owner gets a WhatsApp (`ota_booking_attention`). The front desk must move the guest or call the OTA.
- A booking for a room type that is not linked stays **Waiting** (not acknowledged to Channex) until the room is linked; Channex emails a warning after 30 minutes.
- Rates go **before GST**, as rupee strings (`"2949.00"`), never paise.
- OYO / Treebo prices are only watched. The owner changes them in OYO OS / the Treebo partner app.
- Changing a hotel's property id resets its room links and sends everything again; the hotel goes back to draft.
- If an OTA changes the **room type or number of rooms** of a booking, Wayinn only applies the new dates; the front desk must fix the rooms by hand (the booking shows under "Bookings from the OTAs").

## 7. Not done yet

- Never tested against the real Channex servers (all tests use a fake Channex). Do the staging smoke test in section 5 before the first real hotel.
- Child / extra-adult prices are not sent (one rate per room type and night).
- One rate plan per room type (no separate breakfast / non-refundable plans yet).
