#!/bin/bash
# Prints, as NAME=value lines, how to reach this checkout's dev database,
# starting it if it is down. Run by the quicktest client only when it has to
# start a server.
#
#   DB_HOST=<host:port>  DB_USER=...  DB_PASSWORD=...
#   QUICKTEST_DB_CONTAINER=<its name>
#   QUICKTEST_DB_SYSTEM_ID=<the cluster's system identifier>
#
# THE CONTAINER IS THE ONE `cli/instance.sh` NAMES for this checkout and
# DEV_ID (`wsfs-aitutor-db-<id>`, or `wsfs-aitutor-db` with none), and the
# credentials are read off that container. The server only ever touches a
# database called `quicktest` inside it, which it drops and recreates on every
# run, and only after checking that the server it reached has this system id:
# an address that turns out to lead to some other Postgres is refused.
set -euo pipefail

CLI="$(cd "$(dirname "${BASH_SOURCE[0]}")/../cli" && pwd)"
source "$CLI/instance.sh"
DOCKER_DIR="$CLI/../docker"
DB="$AI_TUTOR_DB_CONTAINER"

if [ "$(docker inspect -f '{{.State.Running}}' "$DB" 2>/dev/null)" != "true" ]; then
    echo "quicktest: starting $DB" >&2
    docker compose -f "$DOCKER_DIR/dev.compose.yml" up -d db >&2
    "$CLI/db-ready.sh" >&2
fi

# The user and password the container was made with (POSTGRES_USER/_PASSWORD).
env_of() {
    docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$DB" | sed -n "s/^$1=//p" | head -1
}
user="$(env_of POSTGRES_USER)"
user="${user:-postgres}"
password="$(env_of POSTGRES_PASSWORD)"

system_id="$(docker exec "$DB" psql -U "$user" -d postgres -tAc 'SELECT system_identifier FROM pg_control_system()')"
if [ -z "$system_id" ]; then
    echo "quicktest: could not read $DB's system identifier" >&2
    exit 1
fi

echo "DB_USER=$user"
echo "DB_PASSWORD=$password"
echo "QUICKTEST_DB_CONTAINER=$DB"
echo "QUICKTEST_DB_SYSTEM_ID=$system_id"

# On the host, or in a dev container on the host's network: the published port.
published="$(docker port "$DB" 5432/tcp 2>/dev/null | head -1 || true)"
if [ -n "$published" ]; then
    port="${published##*:}"
    if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
        echo "DB_HOST=127.0.0.1:$port"
        exit 0
    fi
fi

# In a docker-outside-of-docker dev container: a sibling of the database, so
# join its network and use its name (as ../../dev.sh does for the backend).
SELF_ID=$(grep -oE '/containers/[0-9a-f]{64}/' /proc/self/mountinfo 2>/dev/null | head -1 | cut -d/ -f3 || true)
if [ -n "$SELF_ID" ]; then
    for net in $(docker inspect "$DB" --format '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}'); do
        docker network connect "$net" "$SELF_ID" >/dev/null 2>&1 || true
    done
fi
echo "DB_HOST=$DB:5432"
