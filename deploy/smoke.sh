#!/bin/sh
# Starts the compose stack from an image, checks it, then removes it WITH ITS DATA. For CI and throwaway hosts only.
set -eu
cd "$(dirname "$0")"
export HUB_IMAGE="${1:?Usage: smoke.sh <image>}" COMPOSE_FILE=compose.yaml:compose.local.yaml
export COMPOSE_PROJECT_NAME=sessions-smoke DUMP="${TMPDIR:-/tmp}/sessions-smoke.dump"
say() { echo "ok  $1"; }
sql() { docker compose exec -T db psql -U sessions -d sessions -v ON_ERROR_STOP=1 -tAc "$1"; }
[ -z "$(docker run --rm --entrypoint find "$HUB_IMAGE" /app -name '.env*')" ] || { echo "The image contains an .env file" >&2; exit 1; }; say "no settings file in the image"
trap 'code=$?; [ $code = 0 ] && docker compose down -v; rm -f "$DUMP"; exit $code' EXIT
docker compose up -d --no-build --wait --wait-timeout 90; say "hub and database are healthy"
[ "$(curl -fsS http://localhost:8080/healthz)" = ok ]; curl -fsS http://localhost:8080/ | grep -q '<div id="root"'; say "web app is served"
curl -fsS http://localhost:8080/download/install.sh | sh -n; curl -fsS -o /dev/null http://localhost:8080/download/sessions.mjs; say "daemon downloads are served"
sql "insert into audit(action,target) values ('smoke','before')" >/dev/null
./backup.sh "$DUMP" >/dev/null; sql "delete from audit where action='smoke'" >/dev/null
./restore.sh "$DUMP" --yes >/dev/null; [ "$(sql "select count(*) from audit where action='smoke'")" = 1 ]
docker compose up -d --no-build --wait --wait-timeout 90; say "backup and restore keep the data"
