#!/bin/bash

# How the tutor reads, from what each answer keeps: what was on screen, what
# went with the question (the prefill), every read the tutor made itself and
# in which round, and what it cost.
#
#   ./backend/cli/tutor-reading.sh                 the last 7 days
#   ./backend/cli/tutor-reading.sh --days 30
#   ./backend/cli/tutor-reading.sh --since 2026-12-01 --until 2026-12-08
#   ./backend/cli/tutor-reading.sh --each          a line per answer as well
#   ./backend/cli/tutor-reading.sh --json          the counts as JSON
#
# Read only: its connection makes every transaction read only, and the report
# runs in one READ ONLY transaction, rolled back. It prints counts and
# categories only, never a question, an answer, a file, a user or a path.
# Run it on the host whose backend is running (production: from the
# checkout; a worktree: its own stack). See backend/scripts/tutor_reading.py
# and TUTOR.md ("The prefill").

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
# shellcheck source=instance.sh
source "$REPO_DIR/backend/cli/instance.sh"

case "${1:-}" in
    -h|--help) sed -n '3,18p' "$0" | sed 's/^# \?//'; exit 0 ;;
esac

DOCKER=docker
if ! docker info >/dev/null 2>&1; then DOCKER="sudo docker"; fi

CONTAINER="${AI_TUTOR_BACKEND_CONTAINER:-wsfs-aitutor-backend}"
if ! $DOCKER inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then
    echo "The backend ($CONTAINER) isn't running. Start it first: ./backend/cli/prod.sh, or ./dev.sh in a worktree" >&2
    exit 1
fi

exec $DOCKER exec "$CONTAINER" python -m scripts.tutor_reading "$@"
