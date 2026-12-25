#!/bin/bash

# `docker compose` for this host's production stack, with what it needs:
# its file (backend/docker/prod.compose.yml), its project (`wsfs-aitutor`),
# and backend/.env for the values the file reads. backend/cli/prod.sh uses it;
# so can you, for anything prod.sh doesn't do:
#
#   ./backend/cli/prod-compose.sh ps
#   ./backend/cli/prod-compose.sh logs -f app
#   ./backend/cli/prod-compose.sh stop app
#   ./backend/cli/prod-compose.sh exec db psql -U postgres
#   ./backend/cli/prod-compose.sh run --rm --no-deps app python -m <module>
#
# A bare `docker compose -f backend/docker/prod.compose.yml` would get none of
# that: its project would be called `docker`, after the folder the file is
# in, and the database password would be the example's, not yours.
#
# Never `down -v`: -v deletes the database's volume.

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
BACKEND_DIR="$REPO_DIR/backend"

# shellcheck source=instance.sh
source "$BACKEND_DIR/cli/instance.sh"
# The backend is reached through Caddy. Its own port is published on this
# host's loopback only, for checks run here.
if [ -z "$DEV_ID" ]; then
    export AI_TUTOR_BACKEND_PORTS="127.0.0.1:8001:80"
fi
export HOST_STATIC_DIR="${HOST_STATIC_DIR:-$BACKEND_DIR/static}"

for arg in "$@"; do
    if [ "$arg" = "-v" ] || [ "$arg" = "--volumes" ]; then
        if [ "${1:-}" = "down" ] && [ "${I_MEAN_TO_DELETE_THE_DATABASE:-}" != "yes" ]; then
            echo "Refusing \`down $arg\`: it deletes the database. Back it up first" >&2
            echo "(./backend/cli/backup.sh), then set I_MEAN_TO_DELETE_THE_DATABASE=yes." >&2
            exit 1
        fi
    fi
done

if [ ! -f "$BACKEND_DIR/.env" ]; then
    echo "No backend/.env (see DEPLOY.md)." >&2
    exit 1
fi

# One checkout, one image. Docker otherwise writes into each image when it was
# built, so building the same again gave another: prod.sh replaced a backend
# that was up to date, and `--previous` went back to the same version.
export BUILDX_NO_DEFAULT_ATTESTATIONS=1

# Building takes the tag `latest` off the image that is running, and Docker may
# drop one no tag names. prod.sh tags each version that answers `serving`; one that
# was started before it did is given that here, to go back to.
if [ "${1:-}" = "build" ] && ! docker image inspect "$COMPOSE_PROJECT_NAME-app:serving" >/dev/null 2>&1; then
    # shellcheck source=host.sh
    source "$BACKEND_DIR/cli/host.sh"
    if answers; then
        # Dropped already, it can't be named: no reason not to build the next.
        docker tag "$(docker inspect -f '{{.Image}}' "$AI_TUTOR_BACKEND_CONTAINER")" "$COMPOSE_PROJECT_NAME-app:serving" \
            || echo "The image of the backend that is running is gone: there is nothing to go back to after this update." >&2
    fi
fi

exec docker compose --env-file "$BACKEND_DIR/.env" -f "$BACKEND_DIR/docker/prod.compose.yml" "$@"
