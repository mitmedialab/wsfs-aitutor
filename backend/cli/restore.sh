#!/bin/bash

# Put a backup made by backup.sh back, on this host or on a new one. See
# DEPLOY.md, "Backups".
#
#   ./backend/cli/restore.sh ~/wsfs-aitutor-backups/<the dump>
#   ./backend/cli/restore.sh <the dump> --yes      without asking first
#   ./backend/cli/restore.sh <the dump> --new-rooms
#                              every file as it is in the backup, and nothing
#                              typed since. Without this, what the rooms still
#                              hold comes back into each file they belong to as
#                              it is opened. NOT for rooms that were lost: they
#                              are put back by themselves, from the backup's own
#                              copy of each, which this deletes. (A backup with
#                              no such copies, from before there were any, gets
#                              new rooms without being asked, on Y-Sweet with
#                              an empty Y_SWEET_STORE.)
#
# The dump is read whole before anything is touched, then restored into a
# new database beside the present one, and only takes its place once it is
# complete. The present one is dumped first (backup.sh, "before-restore"); one
# that can't be dumped is kept beside the new one.
# Whatever fails on the way, the database is the one it was.
#
# Uploaded files the backup holds and this host lacks are put back. No file
# here is overwritten or deleted. Y-Sweet's rooms are put back only into an
# empty Y_SWEET_STORE: rooms already there are newer.
#
# It leaves the backend stopped. Start it with ./backend/cli/prod.sh.

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
BACKEND_DIR="$REPO_DIR/backend"
# shellcheck source=instance.sh
source "$BACKEND_DIR/cli/instance.sh"
# shellcheck source=host.sh
source "$BACKEND_DIR/cli/host.sh"

DUMP=""
YES=0
NEW_ROOMS=0
for arg in "$@"; do
    case "$arg" in
        --yes) YES=1 ;;
        --new-rooms) NEW_ROOMS=1 ;;
        -*) echo "Unknown option: $arg" >&2; exit 1 ;;
        *) DUMP="$arg" ;;
    esac
done
if [ ! -f "$DUMP" ]; then
    echo "Which backup? ./backend/cli/restore.sh <the dump> (yours are in $(backup_dir))" >&2
    exit 1
fi

DB="$(db_name)"
NEW="wsfs_restoring"
REPLACED="wsfs_replaced_$(date -u +%Y%m%d%H%M%S)"
# From template1: the database being replaced can't be the one connected to.
admin() { query template1 "$@"; }
describe() {
    echo "$(query "$1" -c 'select count(*) from users') people, last save $(query "$1" -c "select coalesce(max(timestamp)::text, 'never') from wsfs_text_content")"
}

# --- Read the dump before touching anything -------------------------------------

"$BACKEND_DIR/cli/prod-compose.sh" up -d db
wait_for_db
echo "Reading $DUMP…"
if ! docker exec -i "$AI_TUTOR_DB_CONTAINER" pg_restore --file=/dev/null <"$DUMP" \
    || ! docker exec -i "$AI_TUTOR_DB_CONTAINER" pg_restore --list <"$DUMP" | grep "TABLE DATA public alembic_version" >/dev/null; then
    echo "That is not a whole backup of this app: nothing was changed. Try the one before it." >&2
    exit 1
fi

# One that can't be read is damaged, not empty: it can't be dumped, and is kept.
holds_data=0
if ! migrated="$(query "$DB" -c "select to_regclass('public.alembic_version')" 2>/dev/null)" || [ -n "$migrated" ]; then
    holds_data=1
    echo "The database here now: $(describe "$DB" 2>/dev/null || echo "can't be read")."
else
    # The rooms are not in the backup but in the service backend/.env names.
    echo "This host has no database yet. If it is for practice, give its backend/.env another"
    echo "collaboration service first: what is typed here goes into the rooms it names (DEPLOY.md, \"Practice it\")."
fi
if [ "$YES" -ne 1 ]; then
    [ "$holds_data" -eq 0 ] || echo "It will be replaced with the backup. (A dump of it is made first.)"
    read -r -p "Type restore to go on: " answer
    [ "$answer" = "restore" ] || { echo "Nothing was changed."; exit 1; }
fi

# --- Restore into a new database ------------------------------------------------

if [ -n "$(docker ps -q --filter "name=^${AI_TUTOR_BACKEND_CONTAINER}\$")" ]; then
    echo "Stopping the backend…"
    "$BACKEND_DIR/cli/prod-compose.sh" stop app
fi

saved=1
if [ "$holds_data" -eq 1 ] && ! "$BACKEND_DIR/cli/backup.sh" before-restore; then
    saved=0
fi

echo "Restoring…"
admin -c "set client_min_messages = warning" -c "drop database if exists $NEW with (force)" -c "create database $NEW template template0"
if ! docker exec -i "$AI_TUTOR_DB_CONTAINER" pg_restore -U "$(db_user)" -d "$NEW" \
    --single-transaction --exit-on-error --no-owner <"$DUMP"; then
    admin -c "drop database if exists $NEW with (force)"
    echo "The backup could not be restored. The database is as it was: ./backend/cli/prod.sh starts the backend on it." >&2
    exit 1
fi
restored="$(describe "$NEW")"

# --- Swap it in -------------------------------------------------------------------

admin -c "select count(pg_terminate_backend(pid)) from pg_stat_activity where datname in ('$DB', '$NEW')" >/dev/null
admin --single-transaction -c "alter database \"$DB\" rename to $REPLACED" -c "alter database $NEW rename to \"$DB\""
if [ "$saved" -eq 1 ]; then
    admin -c "drop database $REPLACED with (force)"
else
    echo "The database that was here could not be dumped, so it is kept beside the new one, as $REPLACED." >&2
    echo "Once nothing in it is needed: ./backend/cli/prod-compose.sh exec db dropdb -U $(db_user) $REPLACED" >&2
fi

# --- The files beside it -----------------------------------------------------------

beside="$(cd "$(dirname "$DUMP")" && pwd)"
if [ -z "$(setting BLOB_S3_BUCKET)" ]; then
    mkdir -p "$BACKEND_DIR/blobs"
    if [ -d "$beside/blobs" ]; then
        for file in "$beside"/blobs/*; do
            digest="${file##*/}"
            case "$digest" in *.partial | '*') continue ;; esac
            [ ! -e "$BACKEND_DIR/blobs/$digest" ] || continue
            # Under its own name only once it is whole: the next run skips it.
            cp -- "$file" "$BACKEND_DIR/blobs/$digest.partial"
            mv -- "$BACKEND_DIR/blobs/$digest.partial" "$BACKEND_DIR/blobs/$digest"
        done
    fi
    absent="$(blobs_missing "$DB")"
    [ "$absent" -eq 0 ] || echo "NOTE: $absent uploaded files, plots or pictures are named in the backup and are not in backend/blobs: they will show as missing." >&2
fi
STORE="$(option Y_SWEET_STORE)"
rooms="${DUMP%.dump}.y-sweet.tar.gz"
if [ "$(setting COLLABORATION)" = "y-sweet" ] && [ -n "$STORE" ] && [ -z "$(ls -A "$STORE" 2>/dev/null)" ]; then
    if [ -f "$rooms" ]; then
        mkdir -p "$STORE"
        tar -C "$STORE" -xzf "$rooms"
        echo "Put Y-Sweet's rooms back in $STORE. Restart Y-Sweet if it is running."
    # From before the database kept copies of rooms. Each would be filled from
    # its file's text, and the browser that typed that text would then bring its
    # own copy of the lost room: all of it twice. New rooms have browsers drop
    # those, and there is no copy here to lose.
    elif copies="$(query "$DB" -c "select to_regclass('public.wsfs_room_copies')")" && {
        [ -z "$copies" ] || [ "$(query "$DB" -c "select exists (select from wsfs_room_copies)")" = f ]
    }; then
        NEW_ROOMS=1
    fi
fi
if [ "$NEW_ROOMS" -eq 1 ]; then
    echo "Every file's room will be made anew from its text…"
    if ! "$BACKEND_DIR/cli/prod-compose.sh" run --rm --no-deps -T app python -m wsfs.collaboration.generation reset; then
        echo "That failed. Before you start the backend, or what was typed since comes back:" >&2
        echo "    ./backend/cli/prod-compose.sh run --rm --no-deps app python -m wsfs.collaboration.generation reset" >&2
        exit 1
    fi
fi

echo "Restored: $restored. Start the backend: ./backend/cli/prod.sh"
