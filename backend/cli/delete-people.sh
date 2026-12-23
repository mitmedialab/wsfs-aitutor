#!/bin/bash

# Delete accounts, their workspaces, and everything in those: every version of
# every file, every run, every chat. For good. Take a backup first
# (./backend/cli/backup.sh).
#
#   ./backend/cli/delete-people.sh ada@example.edu
#   ./backend/cli/delete-people.sh 'loadtest-%'     everybody whose email starts so
#
# It lists whom it found and asks first (--yes: doesn't ask), and deletes all of
# them or nobody. `%` stands for anything; every other character is itself.
#
# Somebody who also wrote in ANOTHER person's workspace is refused: a file is
# read by putting together everything that was ever written in it, so without
# their part the other person's file could not be read again.
#
# What stays: uploaded files, of which one may belong to several people; the
# texts files were made with (`wsfs_texts`); what the collaboration service
# keeps of files they had open; and the backups.
# See backend/scripts/delete_people.py.

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
# shellcheck source=instance.sh
source "$REPO_DIR/backend/cli/instance.sh"

case "${1:-}" in
    "" | -h | --help) sed -n '3,20p' "$0" | sed 's/^# \?//'; exit 1 ;;
esac

DOCKER=docker
if ! docker info >/dev/null 2>&1; then DOCKER="sudo docker"; fi

exec $DOCKER exec -i "${AI_TUTOR_BACKEND_CONTAINER:-wsfs-aitutor-backend}" python -m scripts.delete_people "$@"
