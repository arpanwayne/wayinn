#!/usr/bin/env bash
# Wayinn — deploy the latest main on the EC2 server.
# Run on the server as the ubuntu user, from anywhere:   bash /home/ubuntu/wayinn/deploy/deploy.sh
# Options:  --no-frontend   skip the frontend build (backend-only releases)
#           --branch NAME   deploy another branch (default: main)
set -euo pipefail

APP_DIR="${APP_DIR:-/home/ubuntu/wayinn}"
WEB_DIR="${WEB_DIR:-/var/www/wayinn}"
BACKUP_DIR="${BACKUP_DIR:-/home/ubuntu/wayinn-backups}"
DB_NAME="${DB_NAME:-wayinn}"
PM2_APP="${PM2_APP:-wayinn-api}"
BRANCH="main"
FRONTEND=1
while [ $# -gt 0 ]; do
  case "$1" in
    --no-frontend) FRONTEND=0 ;;
    --branch) BRANCH="$2"; shift ;;
    *) echo "Unknown option $1"; exit 1 ;;
  esac
  shift
done

say() { printf '\n\033[1;31m▶ %s\033[0m\n' "$*"; }
cd "$APP_DIR"

say "1/7 Checking the server copy is clean"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "There are local changes on the server (git status). Commit or discard them first:"
  git status --short --untracked-files=no
  exit 1
fi
PREV=$(git rev-parse --short HEAD)
echo "Currently deployed: $PREV"

say "2/7 Database backup"
mkdir -p "$BACKUP_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)
sudo -u postgres pg_dump -Fc "$DB_NAME" > "$BACKUP_DIR/wayinn-$STAMP-before-$PREV.dump"
ls -lh "$BACKUP_DIR/wayinn-$STAMP-before-$PREV.dump"
# keep the last 20 backups
ls -1t "$BACKUP_DIR"/wayinn-*.dump 2>/dev/null | tail -n +21 | xargs -r rm -f

say "3/7 Pulling $BRANCH"
git fetch origin "$BRANCH"
git checkout -q "$BRANCH"
git pull --ff-only origin "$BRANCH"
NEW=$(git rev-parse --short HEAD)
echo "Deploying $PREV → $NEW"
git log --oneline "$PREV..$NEW" | head -20 || true

say "4/7 Backend packages + database migrations"
cd "$APP_DIR/backend"
npm ci --omit=dev --no-audit --no-fund
npm run migrate

say "5/7 Restarting the API"
pm2 restart "$PM2_APP" --update-env
sleep 3

say "6/7 Frontend"
if [ "$FRONTEND" = 1 ]; then
  cd "$APP_DIR/frontend"
  npm ci --no-audit --no-fund
  npm run build
  sudo mkdir -p "$WEB_DIR"
  sudo rsync -a --delete dist/ "$WEB_DIR/"
  echo "Frontend copied to $WEB_DIR"
else
  echo "Skipped (--no-frontend)"
fi

say "7/7 Health check"
for i in 1 2 3 4 5; do
  if curl -fsS http://127.0.0.1:4000/api/health >/dev/null; then
    echo "API healthy. Deployed $NEW."
    echo "Roll back if needed:  git -C $APP_DIR checkout $PREV && pm2 restart $PM2_APP"
    echo "DB backup:            $BACKUP_DIR/wayinn-$STAMP-before-$PREV.dump"
    exit 0
  fi
  sleep 3
done
echo "API did not answer /api/health. Check: pm2 logs $PM2_APP --lines 50"
exit 1
