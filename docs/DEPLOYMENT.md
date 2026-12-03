# Wayinn — deployment guide

Server: AWS EC2 (ap-south-1, Ubuntu), user `ubuntu`. Live at https://wayinn.wayneesolutions.com

| What | Where |
|---|---|
| Code | `/home/ubuntu/wayinn` (git, branch `main`) |
| API | PM2 app `wayinn-api`, port 4000 (`deploy/ecosystem.config.cjs`) |
| Frontend | built into `/var/www/wayinn`, served by nginx (`deploy/nginx.conf`) |
| Database | Postgres on the same server, database/user `wayinn` |
| Settings | `backend/.env` (DATABASE_URL, JWT_SECRET, PUBLIC_APP_URL=https://wayinn.wayneesolutions.com) |
| DB backups | `/home/ubuntu/wayinn-backups/` (made by the deploy script, last 20 kept) |

---

## Normal deployment (every release)

1. Merge the PR into `main` on GitHub.
2. Open the server: AWS console → EC2 → instance → **Connect** (EC2 Instance Connect), or SSH as `ubuntu`.
3. Run:
   ```bash
   bash /home/ubuntu/wayinn/deploy/deploy.sh
   ```
   Backend-only release (no UI change):
   ```bash
   bash /home/ubuntu/wayinn/deploy/deploy.sh --no-frontend
   ```

The script does, in order:
1. Stops if someone edited files on the server (so nothing is overwritten silently).
2. **Backs up the database** (`pg_dump`) to `/home/ubuntu/wayinn-backups/`.
3. Pulls `main`, shows the commits being deployed.
4. Installs backend packages and runs database migrations.
5. Restarts `wayinn-api`.
6. Builds the frontend and copies it to `/var/www/wayinn`.
7. Checks `/api/health` and prints the rollback command and backup file.

First time only (the script is new): `cd /home/ubuntu/wayinn && git pull origin main`, then run it.

## After deploying — 2-minute check
- Open https://wayinn.wayneesolutions.com, log in as front desk, open Front desk and Bookings.
- Hard refresh the browser (Ctrl+Shift+R) so the new frontend loads.
- `pm2 logs wayinn-api --lines 30` shows no errors.

## Rollback
```bash
cd /home/ubuntu/wayinn
git checkout <previous commit printed by the script>
pm2 restart wayinn-api
cd frontend && npm run build && sudo rsync -a --delete dist/ /var/www/wayinn/
```
Restore the database **only if a migration broke data**:
```bash
pm2 stop wayinn-api
sudo -u postgres pg_restore --clean --if-exists -d wayinn /home/ubuntu/wayinn-backups/<file>.dump
pm2 start wayinn-api
```

## Rules
- Never run `npm test`, `npm run seed` or `npm run demo-data` on the live server — they change the demo hotel's data.
- Never edit code directly on the server; change it in GitHub and deploy.
- Take a manual backup before anything unusual: `sudo -u postgres pg_dump -Fc wayinn > ~/wayinn-backups/manual-$(date +%F).dump`

---

## Release 2 Dec 2026 — test fixes (PR #26)

| # | Fix | How to check after deploy |
|---|---|---|
| 1 | Owner WhatsApp commands now get a reply even if Wayinn never messaged the owner before (shared number) | Owner sends `STATUS` to the Wayinn WhatsApp number → full summary comes back |
| 2 | One open cleaning task per room (no duplicates in HK list / day-end report) | Check out a room, then add a cleaning task for the same room in Housekeeping → still one task, priority/note updated |
| 3 | After checkout, the housekeeping team numbers get the cleaning message with "Reply DONE <room>" | Check out a room → housekeeping phone gets the message; reply `DONE <room>` → task closes |
| 4 | Guest name clearing on room-type change — not reproduced, waiting for exact steps | — |
| 5 | Advance taken with a booking (or a later deposit) sends the guest `deposit_received` | Create a booking with an advance → guest gets the payment received message |

Deploy: **no migration, backend only** →
```bash
cd /home/ubuntu/wayinn && git pull origin main      # first time, to get deploy.sh
bash deploy/deploy.sh --no-frontend
```

---

## Release 3 Dec 2026 — documents, ID check, single QR print, hotel logo

| # | Fix | How to check after deploy |
|---|---|---|
| 1 | **WhatsApp documents reach the dashboard.** "Ask on WhatsApp" now remembers which guest (and booking) asked. The photo or PDF the guest sends back is saved on that guest, even if (a) another hotel on the shared Wayinn number messaged the same phone later (before, the file went to that other hotel), or (b) several guests share one phone (before, it could land on a different guest). PDFs that WhatsApp labels `application/octet-stream` are accepted. Front desk now lists every WhatsApp document of the last 2 days, matched or not, with a link to the guest. | Open a booking → **Ask on WhatsApp** → send a photo of an ID from that phone → it appears on the booking within ~20 s and on Front desk under *ID documents on WhatsApp* |
| 2 | **Uploads must be a real ID.** The file must really be a JPG/PNG/WebP/PDF (checked from its bytes), and a photo is read on the server (OCR, nothing leaves the server). A photo with no ID details (social media post, selfie, dummy picture) is refused: *"This does not look like an ID"*. The desk can still **Save anyway** with a reason (for a blurry real ID); it is then marked *Not verified* and logged. Photos guests send on WhatsApp get the same check: a non-ID is marked *Not an ID* and the guest is asked for a clear photo. The type (Aadhaar, PAN, passport…) is recognised automatically. PDFs are accepted without reading them (e-Aadhaar PDFs are password protected). | Upload a random picture on a booking → refused. Upload a photo of an Aadhaar/PAN → saved with a green **ID verified** label |
| 3 | **Print one room's QR card.** Setup → QR codes: each card has **Print** (just that room) and **Download** (a PNG of that card). There is a room-number search too. | Print one card → the print preview shows only that room |
| 4 | **Hotel logo.** Setup → Hotel & tax → **Hotel logo** (PNG/JPG/WebP, up to 5 MB, stored as a PNG of at most 800×400). It is printed at the top of invoices and bills. | Upload a logo → open any bill → Print → logo at the top left |

Deploy: **migration + new backend packages + frontend** →
```bash
bash /home/ubuntu/wayinn/deploy/deploy.sh
```
- `npm run migrate` should print `applied 014_id_check_doc_requests_logo.sql` (adds 2 columns to `guest_documents` and 2 new tables `document_requests`, `hotel_logos`; nothing is deleted or changed).
- New backend packages: `sharp` (image resize) and `tesseract.js` + `@tesseract.js-data/eng` (OCR). `npm ci` installs them; no system packages are needed on Ubuntu x64.
- The OCR uses about 100–150 MB of extra memory while it works and takes 1–3 s per photo (up to ~8 s for a photo that is not an ID, because it tries all 4 rotations). If the server runs short of memory, set `ID_CHECK=off` in `backend/.env` and `pm2 restart wayinn-api --update-env`: the file-type check stays on, only the OCR stops.
- Documents uploaded before this release have no check result and show no label.

### If WhatsApp documents still do not arrive after this
That means Meta is not delivering the message to Wayinn (nothing reaches the server). Check, on the server: `pm2 logs wayinn-api --lines 200 | grep -i "whatsapp"`. Every received document now prints a line `WhatsApp document <id> saved for hotel …`; a failed download prints `could not be downloaded`. If nothing appears when the guest sends a photo, in Meta → App → WhatsApp → Configuration: the callback URL must be `https://wayinn.wayneesolutions.com/api/webhooks/whatsapp/shared` (or `/api/webhooks/whatsapp/<hotel id>` for a hotel with its own number) and the **messages** webhook field must be subscribed.
