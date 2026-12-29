#!/bin/bash

# Start production on this host, or update it to this checkout: build the
# backend's image and that of the documents' host (hocuspocus/, through which
# people type in one file together), then (re)start them, Postgres and Caddy,
# and wait until the site answers. Migrations run as the backend starts. See
# DEPLOY.md.
#
#   ./backend/cli/prod.sh            serving the frontend in backend/static
#   ./backend/cli/prod.sh <dir>      ... or the one built in <dir>
#   ./backend/cli/prod.sh --previous  go back: start the backend and
#                                    the documents' host that ran before
#                                    these, without building. If these
#                                    migrated the database, that is undone
#                                    first, after a backup.
#
# Reads backend/.env, and refuses to start without what production needs in
# it. The frontend is built first, by backend/cli/build-frontend.sh.

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
BACKEND_DIR="$REPO_DIR/backend"
ENV_FILE="$BACKEND_DIR/.env"

# The container names: `wsfs-aitutor-backend` and `wsfs-aitutor-db` in a
# checkout of its own, as on the production host. (prod-compose.sh, which
# runs compose below, reads the same.)
# shellcheck source=instance.sh
source "$BACKEND_DIR/cli/instance.sh"
# shellcheck source=host.sh
source "$BACKEND_DIR/cli/host.sh"

GO_BACK=0
if [ "${1:-}" = "--previous" ]; then
    GO_BACK=1
    shift
fi
# The image compose builds for `app` (tagged `latest`). Two more tags are kept
# here: `serving`, the last one that answered, and `previous`, the one that
# did before it. Docker may drop an image as soon as no tag names it, even one
# that is running.
# The documents' host has the same three, and goes forward and back with the
# backend.
IMAGE="$COMPOSE_PROJECT_NAME-app"
HOST_IMAGE="$COMPOSE_PROJECT_NAME-hocuspocus"

# --- What production needs in backend/.env ------------------------------------

if [ ! -f "$ENV_FILE" ]; then
    echo "No backend/.env. Make one from the example and fill it in (DEPLOY.md):" >&2
    echo "    cp backend/.env.example backend/.env" >&2
    exit 1
fi

missing=()
[ "$(setting ENVIRONMENT)" = "production" ] || missing+=("ENVIRONMENT=production")
[ -n "$(setting SITE_ADDRESS)" ] || missing+=("SITE_ADDRESS (the host name browsers use)")
case "$(setting URL_BASE)" in
    https://*/*) missing+=("URL_BASE with no path or trailing slash (https://<host>): every sign-in callback is built on it") ;;
    https://*) ;;
    *) missing+=("URL_BASE (https://, the same host as SITE_ADDRESS)") ;;
esac
[ -n "$(setting JWT_SECRET_KEY)" ] || missing+=("JWT_SECRET_KEY (openssl rand -hex 32)")
case "$(setting DB_PASSWORD)" in
    "" | postgres) missing+=("DB_PASSWORD (not the example's; openssl rand -hex 24)") ;;
esac
[ -n "$(setting HOCUSPOCUS_SECRET)" ] || missing+=("HOCUSPOCUS_SECRET (openssl rand -hex 32): without it anybody could open any file")
if [ ${#missing[@]} -gt 0 ]; then
    echo "backend/.env is not ready for production. Set:" >&2
    printf '    %s\n' "${missing[@]}" >&2
    exit 1
fi
if [ -z "$(setting BLOB_S3_BUCKET)" ]; then
    echo "Note: BLOB_S3_BUCKET is empty, so files are kept on this disk, in backend/blobs."
fi

# --- The frontend ---------------------------------------------------------------

STATIC_DIR="${1:-${HOST_STATIC_DIR:-$BACKEND_DIR/static}}"
if [ ! -f "$STATIC_DIR/index.html" ]; then
    echo "No frontend build at $STATIC_DIR (no index.html there). Build one first:" >&2
    echo "    ./backend/cli/build-frontend.sh" >&2
    exit 1
fi
# Absolute: compose resolves a relative bind-mount source against the compose
# file's directory, not the working directory.
STATIC_DIR="$(cd "$STATIC_DIR" && pwd)"
export HOST_STATIC_DIR="$STATIC_DIR"
echo "Serving the frontend from $STATIC_DIR"
if [ -f "$STATIC_DIR/BUILD_INFO" ]; then
    sed 's/^/    /' "$STATIC_DIR/BUILD_INFO"
fi

# --- Ports 80 and 443 -------------------------------------------------------------

# Caddy needs them. Another program holding one (an earlier site on this host)
# would fail the start halfway, after the backend and database are up, so
# say so before anything starts. Caddy itself holds them on an update.
CADDY_CONTAINER="${AI_TUTOR_CADDY_CONTAINER:-wsfs-aitutor-caddy-server}"
if command -v ss >/dev/null 2>&1 \
    && [ -z "$(docker ps -q --filter "name=^${CADDY_CONTAINER}\$")" ]; then
    held=()
    for port in "${AI_TUTOR_HTTP_PORT:-80}" "${AI_TUTOR_HTTPS_PORT:-443}"; do
        if ss -ltn "sport = :$port" 2>/dev/null | grep -q LISTEN; then
            held+=("$port")
        fi
    done
    if [ ${#held[@]} -gt 0 ]; then
        if [ ${#held[@]} -eq 1 ]; then what="port ${held[0]}"; else what="ports ${held[0]} and ${held[1]}"; fi
        echo "Something else on this host listens on $what, which Caddy needs." >&2
        echo "Stop it first. This shows what it is:" >&2
        echo "    sudo ss -ltnp | grep -E ':($(IFS='|'; echo "${held[*]}")) '" >&2
        exit 1
    fi
fi

# Made here, as this user, so that they aren't made by docker, as root.
mkdir -p "$BACKEND_DIR/caddy_logs" "$BACKEND_DIR/backend_logs" "$BACKEND_DIR/blobs"

# Said last, where it is seen.
warn_without_backup() {
    local age
    age="$(backup_age_hours Z)"
    if [ -z "$age" ] || [ "$age" -ge 26 ]; then
        cat >&2 <<WARNING

    ****************************************************************
    NO BACKUPS ARE BEING MADE: $([ -z "$age" ] && echo "there is none" || echo "the newest is $age hours old"), in
    $(backup_dir), but for what a deploy makes.
    If this disk is lost, so is everybody's work. Back up every hour,
    and off this host: see DEPLOY.md, "Backups".
    ****************************************************************
WARNING
    fi
}

# --- Start --------------------------------------------------------------------

# As a browser asks: through Caddy, by the site's name. Any certificate will do
# here. Caddy has none for a name it is still getting one for, and signs its own
# for one that can't have any (localhost).
site_answers() {
    [[ "$(curl -sk -m 10 --noproxy '*' --resolve "$SITE:$PORT:127.0.0.1" "https://$SITE:$PORT/healthz")" == *'"ok"'* ]]
}
SITE="$(setting SITE_ADDRESS)"
PORT="${AI_TUTOR_HTTPS_PORT:-443}"
image_id() { docker image inspect -f '{{.Id}}' "${2:-$IMAGE}:$1" 2>/dev/null || true; }
running() { docker inspect -f "{{.$1}}" "${2:-$AI_TUTOR_BACKEND_CONTAINER}" 2>/dev/null || true; }
# Both images of one tag, to tell two versions apart by.
version() { printf '%s %s' "$(image_id "$1")" "$(image_id "$1" "$HOST_IMAGE")"; }
# The newest revision an image's code knows, from `alembic heads`.
newest_revision() {
    local said
    said="$(docker run --rm -e DB_HOST=none "$1" alembic heads 2>&1)" || {
        echo "$1 can't say which version of the database it needs: $said" >&2
        return 1
    }
    sed -n 's/ (head)$//p' <<<"$said"
}
# The one the database is at; nothing for a new one. A database that can't be
# asked is not a new one: it would be migrated without a backup.
applied_revision() {
    local migrated
    migrated="$(query "$(db_name)" -c "select to_regclass('public.alembic_version')")" || {
        echo "The database can't say which version it is at (above). Not going on." >&2
        return 1
    }
    [ -z "$migrated" ] || query "$(db_name)" -c "select version_num from alembic_version"
}

# From here until this script ends, no backup is made but its own (backup.sh
# waits). A migration waits five seconds for whoever is reading what it changes,
# then fails, and a backup reads everything for longer.
hold_backups() {
    exec 9>"$(backup_dir)/.lock"
    if ! flock -w 900 9; then
        echo "Another backup has been running for a quarter of an hour. Not migrating beside it." >&2
        exit 1
    fi
}

if [ "$GO_BACK" -eq 1 ]; then
    # From one that answers, to the one before it. From one that never did, to
    # the last that did.
    back=previous
    [ "$(running Image) $(running Image "$AI_TUTOR_HOCUSPOCUS_CONTAINER")" = "$(version serving)" ] || back=serving
    if [ -z "$(image_id "$back")" ]; then
        echo "This host has no backend from before this one ($IMAGE:$back)." >&2
        echo "Check out the commit to go back to, and run ./backend/cli/prod.sh." >&2
        exit 1
    fi
    "$BACKEND_DIR/cli/prod-compose.sh" stop app hocuspocus
    "$BACKEND_DIR/cli/prod-compose.sh" up -d db
    wait_for_db
    applied="$(applied_revision)"
    wanted="$(newest_revision "$IMAGE:$back")"
    if [ -n "$applied" ] && [ "$applied" != "$wanted" ]; then
        echo "The database is at $applied, and the backend before this one knows it up to $wanted."
        # The backup is what brings back anything the downgrade drops.
        if ! "$BACKEND_DIR/cli/backup.sh" before-going-back || ! hold_backups \
            || ! "$BACKEND_DIR/cli/prod-compose.sh" run --rm --no-deps -T app alembic downgrade "$wanted"; then
            echo "The database could not be taken back to $wanted. Restore the backup made before the deploy:" >&2
            echo "    ls $(backup_dir)/*before-deploy.dump" >&2
            echo "    ./backend/cli/restore.sh <the dump> && ./backend/cli/prod.sh --previous" >&2
            exit 1
        fi
    fi
    docker tag "$IMAGE:$back" "$IMAGE:latest"
    # None from before the first update that had it: then this one stays.
    [ -z "$(image_id "$back" "$HOST_IMAGE")" ] || docker tag "$HOST_IMAGE:$back" "$HOST_IMAGE:latest"
else
    "$BACKEND_DIR/cli/prod-compose.sh" build app hocuspocus
fi

# A database this image would migrate is backed up first: the backup is the
# way back from a migration that turns out wrong. No backup, no migration.
"$BACKEND_DIR/cli/prod-compose.sh" up -d db
wait_for_db
applied="$(applied_revision)"
wanted="$(newest_revision "$IMAGE:latest")"
if [ -n "$applied" ] && [ "$applied" != "$wanted" ]; then
    echo "This version migrates the database ($applied to $wanted). Backing it up first."
    if ! "$BACKEND_DIR/cli/backup.sh" before-deploy; then
        echo "Not going on without a backup. Nothing was replaced." >&2
        exit 1
    fi
    hold_backups
fi

# A database that started after the documents' host may be another one, or an
# earlier state of the same (DEPLOY.md, "Losing less than an hour"). The host
# has in memory what it merged and stored with the one before, and would go by
# that. `up` leaves a container that didn't change as it is, so the host is
# stopped first, and forgets.
if [[ "$(running State.StartedAt "$AI_TUTOR_DB_CONTAINER")" > "$(running State.StartedAt "$AI_TUTOR_HOCUSPOCUS_CONTAINER")" ]]; then
    "$BACKEND_DIR/cli/prod-compose.sh" stop hocuspocus
fi

# Before the backend, while the one that serves is still there: the documents'
# host stores what people have open as it stops, and the new one waits for a
# backend.
"$BACKEND_DIR/cli/prod-compose.sh" up -d --no-build --no-deps hocuspocus
"$BACKEND_DIR/cli/prod-compose.sh" up -d --no-build app db caddy
# Docker never sets these back while a container goes on running: one that
# restarted last week still has its count.
restarts="$(running RestartCount)"
host_restarts="$(running RestartCount "$AI_TUTOR_HOCUSPOCUS_CONTAINER")"

# The Caddyfile is mounted as one file, and `git pull` replaces it rather
# than writing into it: the running Caddy keeps reading the old one, and
# `up` sees no change to recreate it for. So compare, and recreate it when
# what it reads is not what is checked out.
if ! docker exec "$CADDY_CONTAINER" cat /etc/caddy/Caddyfile 2>/dev/null \
    | cmp -s - "$BACKEND_DIR/Caddyfile"; then
    echo "The Caddyfile changed: restarting Caddy with it."
    "$BACKEND_DIR/cli/prod-compose.sh" up -d --force-recreate caddy
fi

echo "Waiting for the backend (migrations run first)…"
for _ in $(seq 1 90); do
    if answers && documents_answer; then
        if [ "$(version latest)" != "$(version serving)" ]; then
            for image in "$IMAGE" "$HOST_IMAGE"; do
                # Going back leaves `previous`: a second --previous must not return
                # to the version just left.
                [ "$GO_BACK" -eq 1 ] || [ -z "$(image_id serving "$image")" ] || docker tag "$image:serving" "$image:previous"
                docker tag "$image:latest" "$image:serving"
            done
        fi
        # A first certificate takes some seconds.
        for _ in $(seq 1 30); do
            if site_answers; then
                echo "The backend answers. Production is at https://$SITE$([ "$PORT" = 443 ] || echo ":$PORT")/"
                warn_without_backup
                exit 0
            fi
            sleep 2
        done
        echo "The backend answers, but https://$SITE doesn't: Caddy ($(docker inspect -f '{{.State.Status}}, restarted {{.RestartCount}} times' "$CADDY_CONTAINER" 2>&1)) doesn't pass requests on to it. Its log:" >&2
        docker logs --tail 30 "$CADDY_CONTAINER" >&2 || true
        echo "See DEPLOY.md, \"When something is wrong\"." >&2
        exit 1
    fi
    # Docker starts it again each time it exits: it is not going to answer.
    if [ "$(running RestartCount)" -ge $((restarts + 3)) ] || [ "$(running RestartCount "$AI_TUTOR_HOCUSPOCUS_CONTAINER")" -ge $((host_restarts + 3)) ]; then break; fi
    sleep 2
done

if answers; then
    trouble="doesn't"
    if said="$(documents_say)"; then
        read -r _ _ _ _ why _ <<<"$said"
        trouble="is not well: $why"
        [[ "$why" != well && "$why" != owed ]] || trouble="has not heard from this backend yet"
    fi
    echo "The backend answers, but the documents' host $trouble ($(docker inspect -f '{{.State.Status}}, restarted {{.RestartCount}} times' "$AI_TUTOR_HOCUSPOCUS_CONTAINER" 2>&1)): people see each other's typing late. Its log:" >&2
    docker logs --tail 60 "$AI_TUTOR_HOCUSPOCUS_CONTAINER" >&2 || true
    echo "To go back to the version before, if there was one: ./backend/cli/prod.sh --previous" >&2
    exit 1
fi
# Up, and not ready: a full disk, say. It says which.
docker exec "$AI_TUTOR_BACKEND_CONTAINER" python -c "$SAY_READY" >&2 2>/dev/null || true
echo "The backend did not answer: it $([ "$(running RestartCount)" -gt "$restarts" ] && echo "stops as it starts" || echo "is still starting after three minutes"). Its log:" >&2
docker logs --tail 60 "$AI_TUTOR_BACKEND_CONTAINER" >&2 || true
if [ "$GO_BACK" -eq 0 ] && [ -n "$(image_id serving)" ]; then
    echo >&2
    if [ "$(version latest)" = "$(version serving)" ]; then
        # Going back would undo a version, and its migrations, that did run.
        echo "The site is down. This same version ran here before: put right what changed since, in backend/.env say, and run ./backend/cli/prod.sh again." >&2
    else
        echo "The site is down. To go back to the version before: ./backend/cli/prod.sh --previous" >&2
    fi
fi
exit 1
