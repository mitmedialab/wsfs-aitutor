#!/bin/bash

# Everything kept about one person, as one zip: their files with every version,
# their conversations with the tutor, their runs and drafts, and every picture
# or other file any of it names. For when they, or their school, ask for it.
#
#   ./backend/cli/export-person.sh someone@example.edu
#   ./backend/cli/export-person.sh someone@example.edu /somewhere/theirs.zip
#
# By email, or by the account's id. Written to ~/wsfs-aitutor-exports/ unless a
# file is named, readable by you alone. It only reads, so it can run during class.
# It is that person's private work: give it to nobody else, and delete it here
# once it has been handed over. See backend/scripts/export_person.py.

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
# shellcheck source=instance.sh
source "$REPO_DIR/backend/cli/instance.sh"

case "${1:-}" in
    "" | -h | --help) sed -n '3,13p' "$0" | sed 's/^# \?//'; exit 1 ;;
esac

DOCKER=docker
if ! docker info >/dev/null 2>&1; then DOCKER="sudo docker"; fi

CONTAINER="${AI_TUTOR_BACKEND_CONTAINER:-wsfs-aitutor-backend}"
if ! $DOCKER inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then
    echo "The backend ($CONTAINER) isn't running. Start it first: ./backend/cli/prod.sh" >&2
    exit 1
fi

umask 077
OUT="${2:-$HOME/wsfs-aitutor-exports/$(date -u +%Y%m%dT%H%M%SZ).zip}"
mkdir -p "$(dirname "$OUT")"
# Under another name until it is whole.
trap 'rm -f -- "$OUT.partial"' EXIT
if ! $DOCKER exec "$CONTAINER" python -m scripts.export_person "$1" > "$OUT.partial"; then
    echo "No export was made." >&2
    exit 1
fi
mv -- "$OUT.partial" "$OUT"
echo "Exported: $OUT ($(du -h "$OUT" | cut -f1)). Its README.txt says what is in it."
