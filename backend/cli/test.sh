#!/bin/bash
# The backend's whole test suite, in a fresh image and database of its own:
#   ./backend/cli/test.sh [pytest arguments]
# Exits with pytest's status.

BACKEND_DIR="$(git rev-parse --show-toplevel)/backend"
DOCKER_DIR="$BACKEND_DIR/docker"

# WHICH STACK: in a worktree, the run's compose project and its database
# container carry the worktree's id (backend/cli/instance.sh), so runs in two
# worktrees at once don't take each other's down. Two runs in one checkout
# still do.
# shellcheck source=instance.sh
source "$BACKEND_DIR/cli/instance.sh"

# ITS OWN COMPOSE PROJECT, always, whatever the shell says: `down` below takes
# volumes and orphans with it, and under compose's default project name (the
# directory, `docker`) it would take those of any other stack started from a
# directory of that name.
export COMPOSE_PROJECT_NAME="wsfs-aitutor-test${DEV_ID:+-$DEV_ID}"

compose() {
  docker compose -f "$DOCKER_DIR/test.compose.yml" "$@"
}

down() {
  compose down -v --remove-orphans
}

down

compose up --build --force-recreate -d || { down; exit 2; }

# Wait for the test-app service to be healthy. "(healthy)", not "healthy",
# which "unhealthy" contains too.
for _ in $(seq 300); do
  compose ps | grep "test-app" | grep -q "(healthy)" && break
  echo "Waiting for test-app to be healthy..."
  sleep 1
done
if ! compose ps | grep "test-app" | grep -q "(healthy)"; then
  echo "test-app did not become healthy:" >&2
  compose logs --tail 40 test-app >&2
  down
  exit 2
fi

# Run pytest in the test-app container, forwarding any arguments passed to this script
compose exec test-app pytest -v -s "$@"
status=$?

down
exit $status
