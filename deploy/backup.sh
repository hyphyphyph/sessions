#!/bin/sh
# Writes a compressed database dump. It contains full transcripts: store it accordingly.
set -eu
cd "$(dirname "$0")"; umask 077
OUT="${1:-sessions-$(date +%Y%m%d-%H%M%S).dump}"
docker compose exec -T db pg_dump -U sessions -Fc sessions > "$OUT.partial"
mv "$OUT.partial" "$OUT"; echo "Wrote $OUT"
