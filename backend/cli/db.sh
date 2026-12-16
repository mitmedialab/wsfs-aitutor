# #!/bin/bash

# Starts the development database

source "$(dirname "${BASH_SOURCE[0]}")/instance.sh"
DOCKER_DIR="$(git rev-parse --show-toplevel)/backend/docker"

docker compose -f "$DOCKER_DIR/dev.compose.yml" up db --build