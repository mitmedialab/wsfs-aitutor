#!/bin/bash

# Start production on this host, or update it to this checkout: build the
# backend's image, then (re)start the backend, Postgres and Caddy, and wait
# until the backend answers. Migrations run as the backend starts. See
# DEPLOY.md.
#
#   ./backend/cli/prod.sh            serving the frontend in backend/static
#   ./backend/cli/prod.sh <dir>      ... or the one built in <dir>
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

# --- What production needs in backend/.env ------------------------------------

if [ ! -f "$ENV_FILE" ]; then
    echo "No backend/.env. Make one from the example and fill it in (DEPLOY.md):" >&2
    echo "    cp backend/.env.example backend/.env" >&2
    exit 1
fi

# The value backend/.env gives NAME (the last line that sets it, quotes
# removed). Read, never printed.
setting() {
    sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 \
        | sed -E 's/[[:space:]]+#.*$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/'
}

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
case "$(setting COLLABORATION)" in
    liveblocks) [ -n "$(setting LIVEBLOCKS_SECRET_KEY)" ] || missing+=("LIVEBLOCKS_SECRET_KEY") ;;
    y-sweet) [ -n "$(setting Y_SWEET_CONNECTION_STRING)" ] || missing+=("Y_SWEET_CONNECTION_STRING") ;;
    *) missing+=("COLLABORATION (liveblocks or y-sweet)") ;;
esac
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
mkdir -p "$BACKEND_DIR/caddy_logs" "$BACKEND_DIR/blobs"

# --- Start --------------------------------------------------------------------

"$BACKEND_DIR/cli/prod-compose.sh" build app
"$BACKEND_DIR/cli/prod-compose.sh" up -d app db caddy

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
    if docker exec "$AI_TUTOR_BACKEND_CONTAINER" python -c \
        "import urllib.request; urllib.request.urlopen('http://localhost:80/readyz', timeout=5)" \
        >/dev/null 2>&1; then
        port="${AI_TUTOR_HTTPS_PORT:-443}"
        echo "The backend answers. Production is at https://$(setting SITE_ADDRESS)$([ "$port" = 443 ] || echo ":$port")/"
        exit 0
    fi
    sleep 2
done

echo "The backend did not answer within three minutes. Its log:" >&2
docker logs --tail 60 "$AI_TUTOR_BACKEND_CONTAINER" >&2 || true
exit 1
