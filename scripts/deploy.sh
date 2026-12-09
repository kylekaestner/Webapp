#!/usr/bin/env bash
# One-command deploy to the droplet: push origin/server, pull there, run the tests, restart if needed, check health.
#   bash scripts/deploy.sh            restart only if server code changed (server.js, lib/, routes/, live/, parsers/)
#   bash scripts/deploy.sh --restart  always restart
#   bash scripts/deploy.sh --no-restart
# Needs DROPLET_KEY (path to the PuTTY .ppk key; plain ssh doesn't work non-interactively here) and plink on PATH.
# Commit first: this refuses to deploy uncommitted changes, so the droplet never runs code that isn't on origin/server.
set -euo pipefail
HOST=root@167.71.107.245
APP=/var/www/Webapp
KEY="${DROPLET_KEY:?Set DROPLET_KEY to the droplet .ppk key path}"
MODE="${1:-auto}"
ssh_() { plink -batch -i "$KEY" "$HOST" "$@"; }

cd "$(dirname "$0")/.."
[ "$(git rev-parse --abbrev-ref HEAD)" = server ] || { echo "Not on the server branch"; exit 1; }
git diff --quiet && git diff --cached --quiet || { echo "Uncommitted changes: commit first"; exit 1; }

before=$(ssh_ "cd $APP && git rev-parse HEAD")
git push -q origin server
ssh_ "cd $APP && git pull -q origin server"
after=$(ssh_ "cd $APP && git rev-parse HEAD")
[ "$before" = "$after" ] && echo "Droplet already at $(git log --oneline -1 "$after")" || git log --oneline "$before..$after"

echo "Tests on the droplet:"
ssh_ "cd $APP && npm test 2>&1 | grep -E '^ℹ (pass|fail)'" || { echo "Tests failed: not restarting"; exit 1; }

restart=no
case "$MODE" in
  --restart) restart=yes ;;
  --no-restart) restart=no ;;
  *) git diff --name-only "$before" "$after" | grep -qE '^(server\.js|lib/|routes/|live/|parsers/)' && restart=yes ;;
esac
if [ "$restart" = yes ]; then
  ssh_ "pm2 restart dispatch >/dev/null && sleep 5"
  echo "Restarted dispatch"
else
  echo "No restart needed (frontend only: refresh the browser)"
fi
code=$(ssh_ "curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/api/health")
echo "Health: HTTP $code"
[ "$code" = 200 ]
