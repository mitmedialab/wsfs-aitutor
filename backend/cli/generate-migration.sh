#!/bin/bash

# Database migration script using Alembic
# 
# This script manages database schema migrations by:
# 1. Stopping any running database containers
# 2. Starting the database and generate-migrations services
# 3. By default, rebuilds containers unless --no-build is passed
# 4. Optionally setting a custom migration message with --message flag
#
# Usage:
#   ./backend/cli/generate-migration.sh                              # Rebuild containers and run migrations with auto-generated message
#   ./backend/cli/generate-migration.sh --no-build                   # Run migrations without rebuilding containers
#   ./backend/cli/generate-migration.sh --message "Add user table"   # Rebuild containers and run migrations with custom message
#   ./backend/cli/generate-migration.sh --no-build --message "msg"   # Run migrations without rebuilding, with custom message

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

