#!/bin/bash

# Make somebody a platform admin on this host's running backend: the way in
# to a new deployment, whose admin page nobody can open yet.
#
#   ./backend/cli/platform-admin.sh someone@example.edu
#   ./backend/cli/platform-admin.sh someone@example.edu --remove
#
# The email is the one their sign-in provider gives. The account is made if
# there is none. See backend/scripts/platform_admin.py.

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
# shellcheck source=instance.sh
source "$REPO_DIR/backend/cli/instance.sh"

if [ $# -lt 1 ]; then
    sed -n '3,10p' "$0" | sed 's/^# \?//'
    exit 1
fi

CONTAINER="${AI_TUTOR_BACKEND_CONTAINER:-wsfs-aitutor-backend}"
if ! docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true; then
    echo "The backend ($CONTAINER) isn't running. Start it first: ./backend/cli/prod.sh" >&2
    exit 1
fi

exec docker exec "$CONTAINER" python -m scripts.platform_admin "$@"
