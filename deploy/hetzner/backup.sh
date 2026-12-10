#!/usr/bin/env bash
# Back up the Paperclip database and the files you cannot recreate:
#   - PostgreSQL dump (custom format, restore with pg_restore)
#   - secrets master key, instance config and uploaded files from the data volume
#     (without master.key, every stored company secret is unrecoverable)
#
# Keeps the newest $KEEP_DAYS days in ./backups. Copy that folder off the
# server too (Hetzner snapshots, or rsync to another machine).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT=backups
mkdir -p "$OUT"

docker compose exec -T db pg_dump -U paperclip -d paperclip -Fc > "$OUT/db-$STAMP.dump"

docker compose exec -T server tar -C /paperclip --ignore-failed-read -czf - \
  instances/default/secrets \
  instances/default/config.json \
  instances/default/data/storage \
  > "$OUT/files-$STAMP.tar.gz"

chmod 600 "$OUT/db-$STAMP.dump" "$OUT/files-$STAMP.tar.gz"
find "$OUT" -type f \( -name 'db-*.dump' -o -name 'files-*.tar.gz' \) -mtime +"$KEEP_DAYS" -delete

echo "Backup written: $OUT/db-$STAMP.dump, $OUT/files-$STAMP.tar.gz"
