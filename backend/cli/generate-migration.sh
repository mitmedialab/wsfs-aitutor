#!/bin/bash

# Database migration script using Alembic
# 
# Writes a new migration file, from the difference between the models and the
# database, and applies nothing. This stack's containers are taken down first,
# then the database and the service that writes the file are started.
#
# Usage:
#   ./backend/cli/generate-migration.sh                              # rebuild the containers first; an automatic message
#   ./backend/cli/generate-migration.sh --no-build                   # without rebuilding them
#   ./backend/cli/generate-migration.sh --message "Add user table"   # with a message of your own
#   ./backend/cli/generate-migration.sh --no-build --message "msg"   # both

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER_DIR="$SCRIPT_DIR/../docker"
source "$SCRIPT_DIR/instance.sh"

# Initialize variables
BUILD_FLAG="--build"
MIGRATION_MESSAGE=""

# Parse command line arguments

while [[ $# -gt 0 ]]; do
    case $1 in
        --no-build)
            BUILD_FLAG=""
            shift
            ;;
        -m|--message)
            MIGRATION_MESSAGE="$2"
            shift 2
            ;;
        *)
            echo "Unknown option: $1"
            echo "Usage: $0 [--no-build] [-m|--message \"migration message\"]"
            exit 1
            ;;
    esac
done

# Export MIGRATION_MESSAGE if provided
if [[ -n "$MIGRATION_MESSAGE" ]]; then
    export MIGRATION_MESSAGE
fi

docker compose -f "$DOCKER_DIR/dev.compose.yml" down

docker compose -f "$DOCKER_DIR/dev.compose.yml" up $BUILD_FLAG db generate-migrations

