# Handover: Owner on WhatsApp

Live alerts, morning / day-end reports and WhatsApp commands for the hotel owner.
Merged to `main` from PR #25 (`feature/owner-whatsapp-alerts`). Prepared 2 Dec 2026.

---

## 1. What this release adds

| Part | What the owner gets | Needs outside setup? |
|---|---|---|
| **A. Live alerts** | A WhatsApp on each event: new booking, check-in, check-out, cancel / no-show, payment, big discount, void, refund, high / urgent maintenance. Each alert has its own on/off. | 8 WhatsApp templates (section 4) |
| **B. Daily reports** | Morning report (default 08:00) and day-end report (default 22:00). Times are set in Setup, in the hotel's timezone. | Same templates |
| **C. Commands** | The owner sends `STATUS`, `ROOMS`, `HK`, `MAINT`, `KITCHEN`, `TODAY`, `CASH` or `HELP` to the hotel's WhatsApp number and gets an instant reply. | WhatsApp incoming (webhook) must already work |

All settings are in **Setup → Messages & payments → Owner on WhatsApp**:
- up to 5 owner numbers
- 9 alert toggles
- the 2 report times
- commands on / off
- "Send morning / day-end report now" buttons for testing

Things that change for **every** hotel after deploy:
- **Nothing**, until someone saves an owner number. Hotels without owner numbers get no new messages.
- When a number is saved, alerts start **from that moment**. Older events are never sent.
- WhatsApp template values no longer carry new lines (Meta rejects them with error #132018). This applies to all templates. Before, such a message failed; now it goes out.
- Free-text WhatsApp replies can now be up to 4096 characters (before: 1000).

---

## 2. Before you deploy

1. **Back up the production database.** The migration only adds one table, but take a backup anyway.
   ```bash
   pg_dump "$DATABASE_URL" -Fc -f wayinn-before-owner-whatsapp-$(date +%F).dump
   ```
2. Keep **one** API process running jobs, as before (`instances: 1` in the PM2 config). A second instance is safe: `owner_alert_log` stops double messages. It is still better to set `RUN_JOBS=false` or `OWNER_ALERT_JOBS=false` on extra instances.

---

## 3. Deploy steps (EC2, same as before)

```bash
cd /path/to/wayinn && git pull origin main

# API
cd backend && npm ci && npm run migrate        # applies 013_owner_whatsapp.sql
pm2 restart wayinn-api

# Frontend
cd ../frontend && npm ci && npm run build && sudo cp -r dist/. /var/www/wayinn/
```

`npm run migrate` should print `applied 013_owner_whatsapp.sql`. No nginx or `.env` changes are needed.

### What the migration does
- One new table: `owner_alert_log`. It remembers which alert or report has been sent, so each goes out once.
- It does not touch or delete any existing data.

### Optional environment variables (`backend/.env`)

| Variable | Default | Notes |
|---|---|---|
| `OWNER_ALERT_JOBS` | on | Set to `false` to stop all owner alerts and reports (emergency off switch). Commands still work. |
| `OWNER_ALERTS_TICK_SEC` | 30 | How often new events are checked. |

Restart after changing: `pm2 restart wayinn-api --update-env`.

---

## 4. WhatsApp templates (must be done, or alerts and reports fail)

Alerts and reports are business-initiated messages, so Meta needs an approved template for each.

- **Shared Wayinn number:** Super admin → Platform → **WhatsApp** tab → **Create missing templates**.
- **A hotel with its own number:** Setup → Messages & payments → **Create missing templates** (or super admin → the hotel → its WhatsApp keys → **Create missing templates**).

Meta usually approves within minutes. Until a template is approved, its messages show as **failed** in *Recent messages*. Category is **Utility** and language is `en`; Wayinn fills these in by itself.

| Name | Text |
|---|---|
| `owner_new_booking` | New booking at {{1}}. Guest: {{2}}. Stay: {{3}}. Rooms: {{4}}. Amount: {{5}}. Advance: {{6}}. Source: {{7}}. Booking ID: {{8}}. Open Bookings in Wayinn for the details. |
| `owner_checkin_alert` | Check-in at {{1}}: {{2}} has checked in to room {{3}} for {{4}}. Advance: {{5}}. Booking ID: {{6}}. Sent by Wayinn. |
| `owner_checkout_alert` | Check-out at {{1}}: {{2}} has checked out of room {{3}}. Bill total: {{4}}. Paid: {{5}}. Balance due: {{6}}. Sent by Wayinn. |
| `owner_booking_cancelled` | Booking update at {{1}}: booking {{2}} for {{3}} ({{4}}) has been {{5}}. Reason: {{6}}. Sent by Wayinn. |
| `owner_payment_alert` | Payment received at {{1}}: {{2}} as {{3}} from {{4}} ({{5}}). Method: {{6}}. Recorded by: {{7}}. Sent by Wayinn. |
| `owner_attention_alert` | Attention needed at {{1}}: {{2}}. Done by: {{3}}. Please review this in Wayinn. |
| `owner_morning_summary` | Morning report for {{1}}, {{2}}. Arrivals today: {{3}}. Departures today: {{4}}. Vacant rooms ready: {{5}}. Vacant rooms to clean: {{6}}. Pending housekeeping tasks: {{7}}. Open maintenance: {{8}}. Reply TODAY for the guest list or STATUS for the full summary. |
| `owner_night_summary` | Day-end report for {{1}}, {{2}}. Revenue before GST: {{3}} (rooms {{4}}, food {{5}}, other {{6}}). Collected today: {{7}}. Unpaid bills: {{8}}. Occupancy: {{9}}. Restaurant orders: {{10}}. Needs attention: {{11}}. Reply CASH or STATUS for details. |

If Meta **rejects** one, a rejected template cannot be edited. The fix is a new name with a `_v2` suffix in `backend/src/lib/messages.js` (as was done for `hk_task_alert_v2`). Update the code that sends it, and the label in `frontend/src/components/WhatsAppSetup.jsx`.

Command replies (section C) are plain text and need **no** template. WhatsApp allows them because the owner has just written.

---

## 5. Smoke test after deploy (about 10 minutes)

1. `curl https://<domain>/api/health` returns `ok: true`.
2. Templates created and approved (section 4).
3. Log in as the owner → Setup → Messages & payments → **Owner on WhatsApp**. Add your own mobile number and press **Save**.
4. Press **Send morning report now**. The message arrives on WhatsApp, and *Recent messages* shows it as `sent`.
5. Reply `STATUS` from that phone. A live summary comes back within a few seconds. Try `ROOMS` and `CASH` too.
6. As front desk, make a test booking with an advance. Within about 30 seconds a "New booking" message arrives. Cancel the booking: a "Booking update … cancelled" message arrives.
7. `pm2 logs wayinn-api` shows no repeating `owner alerts failed` or `owner summaries failed` errors.
8. Remove your number from the hotel again if it was a client hotel.

---

## 6. Setting it up for a hotel (e.g. Hotel Platinum Inn)

1. Owner (or you, by support login) → Setup → Messages & payments → **Owner on WhatsApp**.
2. Add the owner's number(s). Ask the owner which alerts to keep. For a busy hotel, **Payment received** is the one to switch off first: with it on, the owner gets one message per payment.
3. Set the report times the owner wants and press **Save**.
4. Press **Send morning report now** once. This also matters on the shared number (see the next point).
5. **Shared Wayinn number only:** a command from the owner reaches the hotel that last sent a message to that owner. So the owner must have received at least one message (the test report) before commands work. If one owner has two hotels on the shared number, commands answer for the hotel that messaged last.

---

## 7. How it works (in short)

- **Alerts:** every 30 seconds, the job reads new rows from `audit_logs`, because every sensitive action already writes there. That covers the front desk, the booking page, the channel manager and WhatsApp. A rolled-back action leaves no audit row, so it never alerts. Each row is claimed in `owner_alert_log` (`audit:<id>`) before sending, so it goes out once.
- **Maintenance alerts** come from `maintenance_requests` with priority `high` or `urgent`, created by staff or by a guest through the room QR (key `maint:<id>`).
- **Big discount** means at least the hotel's `discount_alert_pct` (default 20%). Smaller discounts give no alert.
- **Booking and check-in alerts** show the advance paid **at that moment**, not later payments.
- Only events from the **last 15 minutes**, and after the owner numbers were saved, are sent. If the server was down for longer, those events are skipped and not sent late.
- **Reports** go out once a day, at the set time or up to 2 hours later if the server was down at that time (keys `summary:morning:<date>`, `summary:night:<date>`).
- **Commands** are answered only for numbers listed as owner numbers. Anyone else gets no reply.

---

## 8. Where to look when something is wrong

| Symptom | Look at |
|---|---|
| No alerts at all | Owner number saved? Setup → *Recent messages* (status / error). Templates approved? `OWNER_ALERT_JOBS` not `false`? `pm2 logs` |
| Messages show `failed` | The error text in *Recent messages*. Usually "template not approved" or the number is not on WhatsApp |
| One kind of alert missing | That alert's toggle in Setup. Discount: below the threshold? Maintenance: priority below high? |
| Report did not come | Report switched on? Time set correctly? Was the server down for more than 2 hours after that time? |
| `STATUS` gets no reply | Number in the owner list? "Reply to owner commands" ticked? WhatsApp incoming connected (Setup → Connections)? On the shared number: send a test report first |

Useful SQL:
```sql
SELECT * FROM owner_alert_log WHERE hotel_id = <id> ORDER BY created_at DESC LIMIT 30;   -- queued = 0: that alert is switched off
SELECT template, recipient, status, error, created_at FROM notifications_outbox
 WHERE hotel_id = <id> AND template LIKE 'owner_%' ORDER BY id DESC LIMIT 30;
SELECT settings->'owner_alerts' FROM hotels WHERE id = <id>;
```

**Emergency stops:**
- `OWNER_ALERT_JOBS=false` stops all owner alerts and reports.
- For one hotel: remove the owner numbers in Setup.

---

## 9. Rollback

Redeploy the previous commit (`73faff6`) for the API and the frontend. **No database rollback is needed**: the old code ignores `owner_alert_log` and the `owner_alerts` settings.

---

## 10. Code map

| Area | Files |
|---|---|
| Migration | `backend/migrations/013_owner_whatsapp.sql` |
| Alerts, reports, command replies | `backend/src/lib/owner.js` |
| Templates | `backend/src/lib/messages.js` (`owner_*`) |
| Command routing | `backend/src/lib/inbound.js` (`ownerCommand`, checked before Rate Guard and staff replies) |
| Jobs | `backend/src/lib/jobs.js` |
| Settings API, test button | `backend/src/routes/hotel.js` (`settings.owner_alerts`, `POST /api/hotel/owner-alerts/test`) |
| UI | `frontend/src/pages/SettingsConnect.jsx` (`OwnerWhatsApp`) |
| Tests | `backend/test/owner-alerts.test.js` (6 tests; full suite 64/64) |
