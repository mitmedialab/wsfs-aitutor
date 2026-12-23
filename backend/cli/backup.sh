#!/bin/bash

# Back up this host, and check the backup: the database, and whatever else of
# people's work is on this disk (uploaded files, when there is no bucket; and
# Y-Sweet's rooms, when Y_SWEET_STORE says where they are). See DEPLOY.md,
# "Backups", for what it does not hold. restore.sh puts one back.
#
#   ./backend/cli/backup.sh             make one
#   ./backend/cli/backup.sh <label>     ... with a word in its name, as prod.sh
#                                       does before it migrates
#
# Every hour, from cron (crontab -e):
#
#   17 * * * * mkdir -p ~/wsfs-aitutor-backups && cd ~/wsfs-aitutor && ./backend/cli/backup.sh >> ~/wsfs-aitutor-backups/backup.log 2>&1
#
# Settings, from the environment or backend/.env:
#
# BACKUP_DIR           where backups go (default ~/wsfs-aitutor-backups)
# BACKUP_COPY_COMMAND  copies them off this host: run by bash after each
#                      backup, with BACKUP_DIR and BACKUP_FILE (the new dump)
#                      set. In backend/.env, in single quotes:
#                        BACKUP_COPY_COMMAND='aws s3 sync "$BACKUP_DIR" s3://my-backups/wsfs/'
#                        BACKUP_COPY_COMMAND='rsync -a "$BACKUP_DIR/" me@elsewhere:wsfs/'
# KEEP_HOURS, KEEP_DAYS  every backup from the last KEEP_HOURS (24) is kept,
#                      and the last of each day for KEEP_DAYS (14)
# Y_SWEET_STORE        the folder Y-Sweet keeps its rooms in, when on this host
# BACKUP_WAIT_SECONDS  how long to wait for a backup being made to end (900)
#
# Leaves with 1, having said why (to ALERT_* too), when any part of it fails.

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
BACKEND_DIR="$REPO_DIR/backend"
# shellcheck source=instance.sh
source "$BACKEND_DIR/cli/instance.sh"
# shellcheck source=host.sh
source "$BACKEND_DIR/cli/host.sh"

LABEL="${1:-}"
DIR="$(backup_dir)"
KEEP_HOURS="$(option KEEP_HOURS)"; KEEP_HOURS="${KEEP_HOURS:-24}"
KEEP_DAYS="$(option KEEP_DAYS)"; KEEP_DAYS="${KEEP_DAYS:-14}"
WAIT="$(option BACKUP_WAIT_SECONDS)"; WAIT="${WAIT:-900}"

NAME="wsfs-aitutor-$(date -u +%Y%m%dT%H%M%SZ)${LABEL:+-$LABEL}"
OUT="$DIR/$NAME.dump"
ROOMS="$DIR/$NAME.y-sweet.tar.gz"
step="making $DIR"

finish() {
    local status=$?
    # Written under another name until it is checked, so that a backup cut
    # short is never taken for a whole one.
    rm -f -- "$OUT.partial" "$ROOMS.partial"
    if [ "$status" -ne 0 ]; then
        notify "BACKUP FAILED while $step. $([ -e "$OUT" ] && echo "The database's dump is whole: $OUT" || echo "No new backup was made.")" || true
        exit 1
    fi
}
trap finish EXIT

mkdir -p "$DIR"
chmod 700 "$DIR"
# One at a time: prod.sh may make one as cron's begins.
exec 9>"$DIR/.lock"
if ! flock -n 9; then
    step="waiting for another backup, which has been running for more than $WAIT seconds ($DIR/.lock)"
    echo "Another backup is being made. Waiting for it…"
    flock -w "$WAIT" 9
fi

step="dumping the database"
# zstd: a third the size of gzip, in less than half the time.
docker exec "$AI_TUTOR_DB_CONTAINER" pg_dump -U "$(db_user)" -d "$(db_name)" --format=custom --compress=zstd:3 >"$OUT.partial"
chmod 600 "$OUT.partial"

step="reading the dump back"
# All of it, decompressed: a list of contents is at the front of a dump, and
# is there in one that was cut short.
docker exec -i "$AI_TUTOR_DB_CONTAINER" pg_restore --file=/dev/null <"$OUT.partial"
docker exec -i "$AI_TUTOR_DB_CONTAINER" pg_restore --list <"$OUT.partial" | grep "TABLE DATA public alembic_version" >/dev/null
mv "$OUT.partial" "$OUT"

# After the database: a file's bytes are stored before anything names them,
# so every file the dump names is there by now.
files=""
damaged=""
if [ -z "$(setting BLOB_S3_BUCKET)" ]; then
    step="copying the uploaded files (backend/blobs)"
    # Kept once, not once per backup: a file is named by its SHA-256 and never
    # changes. Each is checked against that name as it is copied; a damaged
    # one doesn't keep the others from being copied, and fails the backup last.
    mkdir -p "$DIR/blobs" "$BACKEND_DIR/blobs"
    copied=0
    while IFS= read -r -d '' file; do
        digest="${file##*/}"
        [ ! -e "$DIR/blobs/$digest" ] || continue
        cp -- "$file" "$DIR/blobs/$digest.partial"
        if echo "$digest  $DIR/blobs/$digest.partial" | sha256sum --check --status; then
            mv -- "$DIR/blobs/$digest.partial" "$DIR/blobs/$digest"
            copied=$((copied + 1))
        else
            rm -f -- "$DIR/blobs/$digest.partial"
            damaged="$damaged $digest"
        fi
    done < <(find "$BACKEND_DIR/blobs" -maxdepth 1 -type f -regextype posix-extended -regex '.*/[0-9a-f]{64}' -print0)
    files=", $copied new uploaded files"
fi

STORE="$(option Y_SWEET_STORE)"
if [ -n "$STORE" ]; then
    step="copying Y-Sweet's rooms ($STORE)"
    # 1 is "a file changed while it was read": Y-Sweet goes on writing.
    tar -C "$STORE" -czf "$ROOMS.partial" . || [ $? -eq 1 ]
    gzip --test "$ROOMS.partial"
    chmod 600 "$ROOMS.partial"
    mv "$ROOMS.partial" "$ROOMS"
    files="$files, Y-Sweet's rooms"
fi

step="deleting old backups"
recent="$(date -u -d "$KEEP_HOURS hours ago" +%Y%m%dT%H%M%SZ)"
oldest="$(date -u -d "$KEEP_DAYS days ago" +%Y%m%dT%H%M%SZ)"
kept_day=""
find "$DIR" -maxdepth 1 -name 'wsfs-aitutor-*.dump' -printf '%f\n' | sort -r | while IFS= read -r old; do
    made="${old#wsfs-aitutor-}"; made="${made:0:16}"
    if [[ "$made" > "$recent" ]]; then continue; fi
    if [[ "$made" > "$oldest" ]]; then
        # One with a label was made before something risky: kept as well.
        if [ "$old" != "wsfs-aitutor-$made.dump" ]; then continue; fi
        if [ "${made:0:8}" != "$kept_day" ]; then kept_day="${made:0:8}"; continue; fi
    fi
    rm -f -- "$DIR/$old" "$DIR/${old%.dump}.y-sweet.tar.gz"
done

# After the deleting, so that a copy that keeps failing never fills the disk.
COPY="$(option BACKUP_COPY_COMMAND)"
if [ -n "$COPY" ]; then
    step="copying the backup off this host (BACKUP_COPY_COMMAND)"
    BACKUP_DIR="$DIR" BACKUP_FILE="$OUT" PATH="$PATH:/usr/local/bin" bash -c "$COPY"
    files="$files, copied off this host"
fi

step="checking the uploaded files: these in backend/blobs are damaged:$damaged"
[ -z "$damaged" ]

echo "$(date -u '+%F %T') backed up to $OUT ($(du -h "$OUT" | cut -f1)$files)"
