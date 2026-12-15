#!/bin/bash

# Waits for the database to be ready and available for connections

set -e

source "$(dirname "${BASH_SOURCE[0]}")/instance.sh"

echo "Waiting for database to be ready..."

# Wait for the database to be ready
max_attempts=30
attempt=0
while [ $attempt -lt $max_attempts ]; do
    if docker exec "$AI_TUTOR_DB_CONTAINER" pg_isready -U postgres -d postgres > /dev/null 2>&1; then
        echo "Database is ready!"
        exit 0
    fi
    echo "Waiting for database... (attempt $((attempt + 1))/$max_attempts)"
    sleep 2
    attempt=$((attempt + 1))
done

echo "Error: Database failed to start within expected time"
exit 1
