#!/bin/bash

# Run the whole app locally, as one command with one log.
#
#   ./dev.sh
#
# Starts the two processes that a full local stack needs and interleaves
# their output under a tag apiece:
#
#   backend     ./backend/cli/dev.sh    FastAPI + postgres, :8001, and the
#                                       documents' host (hocuspocus/), :1234
#   frontend    frontend/               the SvelteKit app you open, :5173
#
# ONLY THE LAST ADDRESS MATTERS. The frontend's vite server proxies `/backend`
# to :8001 and `/collaboration` to :1234 (see `frontend/vite.config.ts`), so http://localhost:5173 is the
# whole stack: `/app/` (the workspace), `/login`, `/admin`, and `/vests` (the
# component tests).
#
# WHICH STACK. Every worktree shares one docker daemon, so each stack has an
# id and its container names, compose project and host ports are derived from
# it (see backend/cli/instance.sh). The id defaults to the worktree's directory
# name; with none -- the main checkout -- the original names are used.
#
#   ./dev.sh --id demo      a stack called "demo"
#   ./dev.sh down           stop this worktree's stack: its dev.sh, any vite
#                           left behind, and its containers (data is kept)
#   ./dev.sh down --id demo
#
# Options:
#   --skip-api    start straight away, reusing the API client already in the
#                 tree, instead of regenerating it first
#   --id NAME     which stack this is (also: DEV_ID=NAME; DEV_ID= for none)
#   -h, --help    this text

set -uo pipefail
# NOT `set -e`. This script's job is to hold two processes up and then take
# them all down together; an unchecked failure that skipped the shutdown would
# leave vite servers running on ports the next run needs.

cd "$(git rev-parse --show-toplevel)" || exit 1

SKIP_API=0
COMMAND=up
if [ "${1:-}" = down ]; then COMMAND=down; shift; fi
while [ $# -gt 0 ]; do
    case "$1" in
        --skip-api) SKIP_API=1; shift ;;
        --id) [ $# -ge 2 ] || { echo "--id needs a name" >&2; exit 1; }; export DEV_ID="$2"; shift 2 ;;
        --id=*) export DEV_ID="${1#--id=}"; shift ;;
        -h|--help) sed -n '3,33p' "$0" | sed 's/^# \?//'; exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done

# WHICH STACK -- sets DEV_ID, COMPOSE_PROJECT_NAME, the container names, ports.
ROOT="$(pwd)"
source ./backend/cli/instance.sh
STACK="${DEV_ID:-default}"
STATE_DIR="$(git rev-parse --absolute-git-dir)/dev-sh"
PIDFILE="$STATE_DIR/$STACK.pid"

# Vite and docker both go monochrome when they notice they are writing to a
# pipe rather than a terminal, and everything here is written to a pipe.
export FORCE_COLOR=1

if [ -t 1 ]; then
    C_BACKEND=$'\033[36m'; C_FRONTEND=$'\033[35m'
    C_SELF=$'\033[1;33m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
else
    C_BACKEND=; C_FRONTEND=; C_SELF=; C_DIM=; C_OFF=
fi

say() { printf '%s%-9s%s %s│%s %s\n' "$C_SELF" "dev.sh" "$C_OFF" "$C_DIM" "$C_OFF" "$*"; }

# ---------------------------------------------------------------------------
# Shutting down
# ---------------------------------------------------------------------------

# `./dev.sh down`. Everything that belongs to this stack and nothing that
# belongs to another: a dev.sh recorded in the pidfile, any node or npm left
# running from THIS worktree (a dev.sh that was killed rather than asked
# leaves its vite servers behind), and the compose project named by the id.
# The database directory is not touched; the next start finds it as it was.
stack_down() {
    echo "stopping stack: ${DEV_ID:-default}"

    local pid
    pid=$(cat "$PIDFILE" 2>/dev/null)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        say "asking dev.sh ($pid) to stop…"
        kill -TERM "$pid" 2>/dev/null
        for _ in $(seq 150); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
        kill -0 "$pid" 2>/dev/null && kill_tree "$pid" KILL
    fi

    local p args
    while read -r p args; do
        [ "$p" = "$$" ] && continue
        case "$args" in *vite*|*"npm run"*) ;; *) continue ;; esac
        case "$(readlink "/proc/$p/cwd" 2>/dev/null)" in "$ROOT"|"$ROOT"/*) ;; *) continue ;; esac
        say "stopping leftover $p: ${args:0:60}"
        kill_tree "$p" TERM
    done < <(ps -eo pid=,args=)

    # Leave the backend's network first, or compose cannot remove it.
    local self nets net
    self=$(grep -oE '/containers/[0-9a-f]{64}/' /proc/self/mountinfo 2>/dev/null | head -1 | cut -d/ -f3)
    if [ -n "$self" ]; then
        nets=$(docker inspect "$self" --format '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}' 2>/dev/null)
        for net in $nets; do
            case "$net" in "${COMPOSE_PROJECT_NAME:-docker}"_*) docker network disconnect "$net" "$self" >/dev/null 2>&1 ;; esac
        done
    fi

    docker compose -f backend/docker/dev.compose.yml down --remove-orphans
    docker rm -f "$AI_TUTOR_API_CONTAINER" >/dev/null 2>&1
    rm -f "$PIDFILE"
    echo "stopped."
}

# BY TREE, not by the pid we started. Each of these is an `npm` or a `bash`
# with the process that does the actual work underneath it, and signaling
# only the top of that leaves a vite server orphaned on a port -- which the
# next run discovers as `strictPort` failing for no visible reason. Children
# first, so nothing gets a chance to notice its parent died and print about it.
kill_tree() {
    local pid=$1 sig=${2:-TERM} child
    for child in $(ps -o pid= --ppid "$pid" 2>/dev/null); do
        kill_tree "$child" "$sig"
    done
    kill -"$sig" "$pid" 2>/dev/null
}

PIDS=()
SHUTTING_DOWN=0

shutdown() {
    # Guarded because both the INT trap and the EXIT trap reach here, and
    # because Ctrl-C twice in quick succession is a thing people do.
    [ "$SHUTTING_DOWN" -eq 0 ] || return
    SHUTTING_DOWN=1
    [ -z "${JOINER:-}" ] || kill "$JOINER" 2>/dev/null

    # NOTHING TO SAY IF NOTHING RAN. The EXIT trap fires for the preflight
    # bail-outs too, and announcing a shutdown underneath "something is already
    # listening on 5173" reads as though the thing it just refused to start had
    # started and then stopped.
    [ ${#PIDS[@]} -gt 0 ] || return

    echo
    say "stopping…"
    for pid in "${PIDS[@]}"; do
        kill_tree "$pid" TERM
    done

    # `docker compose up` stops its containers on the way out, which takes a
    # moment longer than a vite server does. Given, then insisted upon.
    local waited=0
    while [ "$waited" -lt 100 ]; do
        local alive=0
        for pid in "${PIDS[@]}"; do
            kill -0 "$pid" 2>/dev/null && alive=1
        done
        [ "$alive" -eq 1 ] || break
        sleep 0.1
        waited=$((waited + 1))
    done
    for pid in "${PIDS[@]}"; do
        kill_tree "$pid" KILL
    done

    # AND THEN STOPPED BY NAME. `docker compose up` is meant to stop its
    # containers on the way out, but here it is a background job's child --
    # which a script starts with Ctrl-C ignored -- and the TERM it gets instead
    # ends it with its containers still running: "stopped." above a backend
    # that went on serving.
    docker compose -f backend/docker/dev.compose.yml stop >/dev/null 2>&1

    # LEFT STOPPED RATHER THAN REMOVED, which is what Ctrl-C on
    # `./backend/cli/dev.sh` on its own does too -- and that script clears them
    # out itself the next time it starts. Running `down` from here would be a
    # second thing this wrapper does that the command it wraps does not.
    say "stopped."
}

if [ "$COMMAND" = down ]; then
    stack_down
    exit 0
fi

# One dev.sh per stack. A second would fail on the ports anyway, but later and
# less clearly.
mkdir -p "$STATE_DIR"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo "stack '${DEV_ID:-default}' is already running (dev.sh $(cat "$PIDFILE")). ./dev.sh down first." >&2
    exit 1
fi
echo $$ > "$PIDFILE"

trap shutdown INT TERM
trap 'shutdown; rm -f "$PIDFILE"' EXIT

# ---------------------------------------------------------------------------
# Before anything starts
# ---------------------------------------------------------------------------

for needed in docker npm git; do
    command -v "$needed" >/dev/null 2>&1 || {
        echo "dev.sh needs $needed on PATH and did not find it." >&2
        exit 1
    }
done

# CHECKED UP FRONT because the failure otherwise arrives disguised. The
# frontend pins :5173 with `strictPort`, so a leftover server there fails the
# new one with a one-line vite error somewhere in a two-way log -- and a stale
# server that is still answering is worse than an error, because everything
# appears to work while you are talking to last session's code.
#
# :8001 IS NOT CHECKED, and that is the point of listing only one port here.
# The backend is expected to already be up -- `backend/cli/dev.sh` opens with
# `docker compose down` precisely so that it can take its own containers back
# off that port. Refusing to start over a busy :8001 would refuse the ordinary
# case.
port_in_use() { (exec 3<>"/dev/tcp/127.0.0.1/$1") >/dev/null 2>&1; }

BUSY=()
for port in 5173; do
    port_in_use "$port" && BUSY+=("$port")
done
if [ ${#BUSY[@]} -gt 0 ]; then
    echo "Something is already listening on: ${BUSY[*]}" >&2
    echo "Stop it first -- otherwise you will be served by it rather than by this run." >&2
    echo "  lsof -ti:${BUSY[0]} | xargs -r kill" >&2
    exit 1
fi

# WHERE THE BACKEND ACTUALLY IS. With docker-in-docker the daemon runs in this
# container, so the ports it publishes land on this container's localhost and
# `localhost:8001` is right. With docker-outside-of-docker this container is
# itself one of the daemon's, a sibling of the backend rather than its host,
# and its localhost has nothing on it -- the frontend's proxy then
# answers every `/backend` request with a 500.
#
# TOLD APART BY ASKING THE DAEMON whether it knows this container, by the id
# docker writes into the paths of the files it mounts here. And then reached
# the way siblings reach each other: by joining the backend's network and
# using its name, which leaves host ports, gateways and firewalls out of it.
BACKEND_CONTAINER=$AI_TUTOR_BACKEND_CONTAINER
SELF_ID=$(grep -oE '/containers/[0-9a-f]{64}/' /proc/self/mountinfo 2>/dev/null | head -1 | cut -d/ -f3)
JOINER=
# UNLESS THIS CONTAINER IS ON THE HOST'S NETWORK (`--network=host`, as a
# some devcontainers are): then it cannot join another network,
# and it does not need to -- the published port is on its own localhost.
#
# WITH A DEV_ID THAT PORT IS DOCKER'S CHOICE (`127.0.0.1::80`, instance.sh),
# made afresh each time the container starts, so it cannot be known here: the
# frontend is started only once the backend's new container is up and has
# one. See `published_port` below.
PORT_PENDING=0
if [ -z "${BACKEND_URL:-}" ] && [ -n "$SELF_ID" ] &&
    [ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$SELF_ID" 2>/dev/null)" = host ]; then
    if [ -n "$DEV_ID" ]; then
        PORT_PENDING=1
        say "this container is on the host's network -- /backend goes to whichever port docker gives $BACKEND_CONTAINER"
    else
        export BACKEND_URL="http://localhost:8001"
        say "this container is on the host's network -- proxying /backend to $BACKEND_URL"
    fi
fi
if [ -z "${BACKEND_URL:-}" ] && [ "$PORT_PENDING" -eq 0 ] && [ -n "$SELF_ID" ] &&
    docker inspect "$SELF_ID" >/dev/null 2>&1; then
    export BACKEND_URL="http://$BACKEND_CONTAINER:80"
    export HOCUSPOCUS_URL="${HOCUSPOCUS_URL:-http://$AI_TUTOR_HOCUSPOCUS_CONTAINER:1234}"
    say "docker is a sibling's -- proxying /backend to $BACKEND_URL"

    # IN THE BACKGROUND, because the network is compose's to make and does not
    # exist until the backend starts. Joined as soon as the container appears.
    # Staying joined is harmless and keeps compose's `down` from deleting the
    # network, which is otherwise what strands a stopped container on a
    # network id that is gone.
    (
        for _ in $(seq 600); do
            nets=$(docker inspect "$BACKEND_CONTAINER" \
                --format '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}' 2>/dev/null) && break
            sleep 1
        done
        for net in $nets; do
            docker network connect "$net" "$SELF_ID" >/dev/null 2>&1
        done
    ) &
    JOINER=$!
    # Out of the job table, so that its finishing is not mistaken by the
    # `wait -n` below for one of the two falling over.
    disown "$JOINER"
fi

# ---------------------------------------------------------------------------
# The API client, regenerated first and on its own
# ---------------------------------------------------------------------------

# `npm run api` in `frontend/` is a step of its own, run first and alone.
#
# BECAUSE `npm run api` IS ITSELF A DOCKER COMPOSE RUN, out of the same
# `backend/docker` directory as the backend -- so the two share a compose
# project, and therefore a network. Started alongside each other, codegen can
# be attaching to that network at the moment `backend/cli/dev.sh` tears it down
# and rebuilds it, and what you get is an intermittent failure in whichever of
# them lost. Run to completion before the backend starts, it cannot race it.
#
# It is also a container build, which is the slowest thing here and has nothing
# to say once it has said it: better over with before two logs start
# interleaving than buried in the middle of them.
if [ "$SKIP_API" -eq 0 ]; then
    say "regenerating the API client (--skip-api to reuse the one in the tree)…"
    if ! ( cd frontend && npm run api ) 2>&1 |
        sed -u "s/^/$(printf '%s%-9s%s %s│%s ' "$C_SELF" "api" "$C_OFF" "$C_DIM" "$C_OFF")/"; then
        echo "API client generation failed -- nothing was started." >&2
        exit 1
    fi
fi

# ---------------------------------------------------------------------------
# The two of them
# ---------------------------------------------------------------------------

# Each runs in a subshell whose output is tagged a line at a time. `sed -u` so
# that a line appears when it is written rather than when a 4KB buffer fills,
# which is the difference between watching a build and watching nothing.
start() {
    local tag=$1 color=$2 dir=$3; shift 3
    local prefix
    prefix=$(printf '%s%-9s%s %s│%s ' "$color" "$tag" "$C_OFF" "$C_DIM" "$C_OFF")
    (
        cd "$dir" || { echo "dev.sh: no such directory: $dir" >&2; exit 1; }

        # THE SUBSHELL'S OWN VOICE, MUTED -- not the command's. Signaled out
        # of a foreground pipeline, bash announces the fact as a bare
        # `Terminated` on a line of its own, and two of those at the end of a
        # shutdown you asked for read as though something had gone wrong with
        # it. This closes fd 2 for the wrapper only; `"$@" 2>&1` below still
        # folds the real process's stderr into the tagged stream, which is
        # where a stack trace has to keep arriving.
        exec 2>/dev/null

        "$@" 2>&1 | sed -u "s/^/$prefix/"
    ) &
    PIDS+=($!)
}

say "starting backend and frontend…"
say "open ${C_SELF}http://localhost:5173${C_OFF} — the backend's port is plumbing."
echo

# The container now there is the LAST run's: `backend/cli/dev.sh` takes it
# down before starting its own, and a port read off it would be stale.
STALE_BACKEND=$(docker inspect -f '{{.Id}}' "$BACKEND_CONTAINER" 2>/dev/null)

start backend  "$C_BACKEND"  .         ./backend/cli/dev.sh

# The port docker published for the backend's new container, once the server
# in it answers there. ANSWERS, not just listens: docker's proxy takes the
# port the moment the container starts, seconds before migrations and the
# app's startup are done, and a page loaded in between gets a 502 for every
# request it makes.
published_port() {
    local state port
    state=$(docker inspect -f '{{.Id}} {{.State.Running}}' "$BACKEND_CONTAINER" 2>/dev/null) || return 1
    [ "${state% *}" != "$STALE_BACKEND" ] && [ "${state#* }" = true ] || return 1
    port=$(docker port "$BACKEND_CONTAINER" 80/tcp 2>/dev/null | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' | head -1)
    [ -n "$port" ] || return 1
    if command -v curl >/dev/null 2>&1; then
        # Any HTTP status is the server talking; 000 is nobody there yet.
        [ "$(curl -s -o /dev/null -m 2 -w '%{http_code}' "http://localhost:$port/openapi.json")" != 000 ] || return 1
    fi
    echo "$port"
}

if [ "$PORT_PENDING" -eq 1 ]; then
    say "the frontend starts once the backend answers (a first build takes a few minutes)…"
    port=
    # Until it does -- or the backend gave up, or you did (Ctrl-C).
    while [ "$SHUTTING_DOWN" -eq 0 ] && kill -0 "${PIDS[0]}" 2>/dev/null; do
        port=$(published_port) && break
        port=
        sleep 1
    done
    if [ -z "$port" ]; then
        [ "$SHUTTING_DOWN" -eq 1 ] && exit 130
        say "the backend exited before it was up — not starting the frontend."
        exit 1
    fi
    export BACKEND_URL="http://localhost:$port"
    # Started after the backend and up in a moment, so it has a port by now.
    port=$(docker port "$AI_TUTOR_HOCUSPOCUS_CONTAINER" 1234/tcp 2>/dev/null | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' | head -1)
    export HOCUSPOCUS_URL="${HOCUSPOCUS_URL:-http://localhost:${port:-1234}}"
    say "backend is up -- proxying /backend to $BACKEND_URL, and /collaboration to $HOCUSPOCUS_URL"
fi

start frontend "$C_FRONTEND" frontend  npm run dev

# EITHER ONE GOING DOWN TAKES THE OTHER WITH IT. Half a stack is not a useful
# thing to be left holding: the app would still load and would
# fail at whatever it first asked the missing piece for, which reads as a bug
# in the code you are writing rather than as a process that died ten minutes
# ago and scrolled away.
wait -n

# ONLY WHEN THAT IS ACTUALLY WHAT HAPPENED. A Ctrl-C also lands here, by way of
# the INT trap shutting everything down and `wait -n` then returning on the
# corpse -- and reporting an unexpected exit after you asked for one is a small
# lie that sends people looking through the log for a crash.
if [ "$SHUTTING_DOWN" -eq 0 ]; then
    say "one of them exited — bringing the rest down."
fi

# 130, THE SHELL'S WORD FOR "INTERRUPTED", when that is what happened -- so that
# a Ctrl-C is not reported to whatever ran this as a failure. Anything else got
# here because a process fell over.
if [ "$SHUTTING_DOWN" -eq 1 ]; then exit 130; fi
exit 1
