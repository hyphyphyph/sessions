#!/bin/sh
# Replaces the current database with a dump made by backup.sh.
set -eu
[ -f "${1:-}" ] || { echo "Usage: restore.sh <file.dump> --yes" >&2; exit 1; }
[ "${2:-}" = "--yes" ] || { echo "This replaces the current Sessions database. Add --yes to continue." >&2; exit 1; }
IN="$(realpath "$1")"; cd "$(dirname "$0")"
docker compose stop hub
docker compose exec -T db pg_restore -U sessions -d sessions --clean --if-exists --no-owner --single-transaction --exit-on-error < "$IN"
docker compose start hub; echo "Restored. Migrations run when the hub starts."
