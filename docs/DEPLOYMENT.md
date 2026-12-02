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
