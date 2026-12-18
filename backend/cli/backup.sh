#!/bin/bash

# Back up this host's database: one compressed dump, kept beside the last
# few. See DEPLOY.md, "Backups", for restoring one.
#
#   ./backend/cli/backup.sh
#
# Every night at 3, from cron (crontab -e):
#
#   0 3 * * * cd ~/wsfs-aitutor && ./backend/cli/backup.sh >> ~/wsfs-aitutor-backups/backup.log 2>&1
#
# BACKUP_DIR   where dumps go (default ~/wsfs-aitutor-backups). OUTSIDE the
#              checkout on purpose: a dump holds every student's work, and
#              nothing in it may be committed or built into an image.
# KEEP         how many to keep (default 14); older ones are deleted.
#
# Files' bytes are not in the dump when BLOB_S3_BUCKET is set: they are in
# the bucket, which keeps its own (turn on its versioning). Without a
# bucket, back up backend/blobs as well.

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
# shellcheck source=instance.sh
source "$REPO_DIR/backend/cli/instance.sh"

DIR="${BACKUP_DIR:-$HOME/wsfs-aitutor-backups}"
KEEP="${KEEP:-14}"
USER_NAME="${DB_USER:-postgres}"
DB="${DB_NAME:-postgres}"

mkdir -p "$DIR"
chmod 700 "$DIR"

OUT="$DIR/wsfs-aitutor-$(date -u +%Y%m%dT%H%M%SZ).dump"
# Written under another name first, so that a dump cut short is never taken
# for a whole one.
docker exec "$AI_TUTOR_DB_CONTAINER" pg_dump -U "$USER_NAME" -d "$DB" --format=custom --compress=6 >"$OUT.partial"
mv "$OUT.partial" "$OUT"
chmod 600 "$OUT"

# The newest KEEP stay.
find "$DIR" -maxdepth 1 -name 'wsfs-aitutor-*.dump' -printf '%T@ %p\n' | sort -rn \
    | tail -n +"$((KEEP + 1))" | cut -d' ' -f2- | while IFS= read -r old; do
    rm -f -- "$old"
done

echo "$(date -u '+%F %T') backed up to $OUT ($(du -h "$OUT" | cut -f1))"
