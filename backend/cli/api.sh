#!/bin/bash

source "$(dirname "${BASH_SOURCE[0]}")/instance.sh"
DOCKER_DIR="$(git rev-parse --show-toplevel)/backend/docker"

docker compose -f "$DOCKER_DIR/openapi.compose.yml" up api --build --force-recreate