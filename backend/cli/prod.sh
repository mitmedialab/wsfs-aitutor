#!/bin/bash

# Exit immediately if a command exits with a non-zero status.
set -e

# Get the directory of the Docker Compose file
BACKEND_DIR="$(git rev-parse --show-toplevel)/backend"
DOCKER_DIR="$BACKEND_DIR/docker"
COMPOSE_FILE="$DOCKER_DIR/prod.compose.yml"

check_exit_status() {
    if [ $? -ne 0 ]; then
        echo "Error: '$1' failed."
        exit 1
    else
        echo "'$1' successful"
    fi
}

# The frontend is NOT built here -- building it needs more RAM than this box has,
# and the output (html/css/js) isn't machine specific. Build it on a dev machine
# and ship it over:
#
#   (dev box) ./backend/cli/deploy-frontend.sh <user@this-host>
#
# That drops the build in $BACKEND_DIR/static, which is what we mount below.
# Pass a directory (or set HOST_STATIC_DIR) to serve a build from elsewhere.
STATIC_DIR="${1:-${HOST_STATIC_DIR:-$BACKEND_DIR/static}}"

if [ ! -f "$STATIC_DIR/index.html" ]; then
    echo "Error: no frontend build found at '$STATIC_DIR' (expected an index.html there)."
    echo ""
    echo "Build and ship one from your dev machine:"
    echo "    ./backend/cli/deploy-frontend.sh <user@host>"
    echo ""
    echo "Or point this script at an existing build:"
    echo "    ./backend/cli/prod.sh /path/to/build"
    exit 1
fi

# Absolute: compose resolves a relative bind-mount source against the compose
# file's directory, not the cwd.
STATIC_DIR="$(cd "$STATIC_DIR" && pwd)"
export HOST_STATIC_DIR="$STATIC_DIR"

echo "Serving frontend from: $STATIC_DIR"
if [ -f "$STATIC_DIR/BUILD_INFO" ]; then
    sed 's/^/    /' "$STATIC_DIR/BUILD_INFO"
fi

# Start services and recreate containers with new images
docker compose -f "$COMPOSE_FILE" up -d --build app db caddy
check_exit_status 'Updating services'

echo "Deployment completed successfully."
