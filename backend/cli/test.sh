#!/bin/bash

BACKEND_DIR="$(git rev-parse --show-toplevel)/backend"
DOCKER_DIR="$BACKEND_DIR/docker"

# ITS OWN COMPOSE PROJECT, always, whatever the shell says: `down` below takes
# volumes and orphans with it, and under compose's default project name (the
# directory, `docker`) it would take those of any other stack started from a
# directory of that name.
export COMPOSE_PROJECT_NAME="wsfs-aitutor-test"

down() {
  docker compose -f "$DOCKER_DIR/test.compose.yml" down -v --remove-orphans
}

down

docker compose -f "$DOCKER_DIR/test.compose.yml" up --build --force-recreate -d

# Wait for the test-app service to be healthy
while ! docker compose -f "$DOCKER_DIR/test.compose.yml" ps | grep "test-app" | grep "healthy"; do
  echo "Waiting for test-app to be healthy..."
  sleep 1;
done

# Run pytest in the test-app container, forwarding any arguments passed to this script
docker compose -f "$DOCKER_DIR/test.compose.yml" exec test-app pytest -v -s "$@"

down