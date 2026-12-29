#!/bin/bash

# The tour's stack: the app as `./dev.sh` runs it, with the stand-in model in
# place of a real one, and the tour's course, lab and teacher made in it.
#
#   tour/demo.sh up              start it all; the app is at http://localhost:5173
#   tour/demo.sh world           make (or find) the tour's course, lab and teacher
#   tour/demo.sh state NAME      put a fresh person where a recording starts,
#                                and print the link that signs you in as them
#   tour/demo.sh record NAME     record one video again (tour/record/NAME.mjs)
#   tour/demo.sh build           build the guide into tour/dist/index.html
#   tour/demo.sh pdf             and that as a black-and-white PDF, for paper or an e-ink tablet
#   tour/demo.sh down            stop it all (the data is kept)
#
# STATES (tour/states/*.mjs): student, student-with-notes, teacher, admin.
# `tour/demo.sh state` lists them, with what each is for.
#
# The stack is called `tour` (backend/cli/instance.sh): its containers, ports
# and database are its own, so it runs beside nothing else but the frontend's
# port, 5173. `TOUR_ID=<another>` gives it another name, and with it a new,
# empty database: for one made before the migrations changed, say. Nothing here
# changes backend/.env; the stand-in is laid over it
# (tour/stand-in-model/compose.yml).

set -uo pipefail
cd "$(git rev-parse --show-toplevel)" || exit 1
export DEV_ID="${TOUR_ID:-tour}"
TOUR="$(pwd)/tour"
STATE_DIR="$(git rev-parse --absolute-git-dir)/dev-sh"
mkdir -p "$STATE_DIR"
STAND_IN_PID="$STATE_DIR/tour-stand-in.pid"
DEV_LOG="$STATE_DIR/tour-dev.log"
# The dev database's data: a named volume. A bind mount in the tree (the
# default) can't be written by Postgres in some devcontainers.
export AI_TUTOR_DB_DATA="${AI_TUTOR_DB_DATA:-ai_tutor_db}"

need_modules() {
    [ -d "$TOUR/node_modules/shiki" ] || (cd "$TOUR" && npm install --no-audit --no-fund >/dev/null)
}

stand_in_up() {
    if [ -f "$STAND_IN_PID" ] && kill -0 "$(cat "$STAND_IN_PID")" 2>/dev/null; then return; fi
    nohup python3 "$TOUR/stand-in-model/server.py" >"$STATE_DIR/tour-stand-in.log" 2>&1 &
    echo $! >"$STAND_IN_PID"
}

# The app answers, and so does the documents' host: no file can be typed in without it.
wait_ready() {
    local host
    host=$(source backend/cli/instance.sh && echo "$AI_TUTOR_HOCUSPOCUS_CONTAINER")
    printf 'waiting for the app'
    for _ in $(seq 1 180); do
        if curl -sf http://localhost:5173/backend/readyz >/dev/null 2>&1 &&
            [ "$(docker inspect -f '{{.State.Health.Status}}' "$host" 2>/dev/null)" = healthy ]; then
            echo ' ready'
            return 0
        fi
        printf '.'
        sleep 2
    done
    echo
    echo "The app did not come up: see $DEV_LOG" >&2
    return 1
}

case "${1:-}" in
    up)
        stand_in_up
        if ! curl -sf http://localhost:5173/backend/readyz >/dev/null 2>&1; then
            DEV_COMPOSE_OVERRIDE="$TOUR/stand-in-model/compose.yml" \
                nohup ./dev.sh --id "$DEV_ID" --skip-api >"$DEV_LOG" 2>&1 &
            wait_ready || exit 1
        elif ! kill -0 "$(cat "$STATE_DIR/$DEV_ID.pid" 2>/dev/null)" 2>/dev/null; then
            echo "Another stack is at port 5173, without the stand-in model. Stop it first (./dev.sh down)." >&2
            exit 1
        fi
        node "$TOUR/lib/world.mjs"
        echo "The app: http://localhost:5173   (its log: $DEV_LOG)"
        echo "Next: tour/demo.sh state student"
        ;;
    world)
        node "$TOUR/lib/world.mjs"
        ;;
    state)
        if [ -z "${2:-}" ]; then
            echo "States:"
            for file in "$TOUR"/states/*.mjs; do
                printf '  %-22s %s\n' "$(basename "$file" .mjs)" "$(sed -n 's/^ \* //p' "$file" | head -n 1)"
            done
            exit 0
        fi
        [ -f "$TOUR/states/$2.mjs" ] || { echo "No state $2: tour/demo.sh state lists them" >&2; exit 1; }
        node "$TOUR/states/$2.mjs"
        ;;
    record)
        [ -f "$TOUR/record/${2:-}.mjs" ] || { echo "No recording ${2:-}: see tour/record/" >&2; exit 1; }
        node "$TOUR/record/$2.mjs"
        ;;
    build)
        need_modules
        (cd "$TOUR" && node build/build.mjs)
        ;;
    pdf)
        need_modules
        [ -d e2e/node_modules/playwright-core ] || (cd e2e && npm install --no-audit --no-fund >/dev/null)
        (cd "$TOUR" && node build/build.mjs && node build/pdf.mjs)
        ;;
    down)
        if [ -f "$STAND_IN_PID" ]; then kill "$(cat "$STAND_IN_PID")" 2>/dev/null; rm -f "$STAND_IN_PID"; fi
        ./dev.sh down --id "$DEV_ID"
        ;;
    *)
        sed -n '3,25p' "$0" | sed 's/^# \?//'
        exit 1
        ;;
esac
