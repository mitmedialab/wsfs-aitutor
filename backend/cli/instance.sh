# Sourced, not run. Says WHICH copy of the dev stack a script is talking to.
#
# Every worktree of this repo shares one docker daemon (docker-outside-of-
# docker), so two stacks that both want a container called `wsfs-aitutor-db`,
# the same compose project, or host port 8001 take each other down. A
# stack therefore has an id, and its names and ports are derived from it. Not
# the container that writes a migration (generate-migration.sh): run one of
# those at a time.
#
#   DEV_ID unset   -> the worktree's directory name when this is a worktree
#                     (.worktrees/issue-324 -> "issue-324"), otherwise none
#   DEV_ID=name    -> that name         (./dev.sh --id name sets it)
#   DEV_ID=        -> none, i.e. the original names and ports, whatever the
#                     directory is called
#
# With no id: project `wsfs-aitutor`, containers `wsfs-aitutor-db` /
# `wsfs-aitutor-backend` / `wsfs-aitutor-hocuspocus`, ports 5556, 8001 and 1234. With one, they are
# `wsfs-aitutor-<id>`, `wsfs-aitutor-db-<id>` and so on, and the host
# ports are chosen by docker (`docker port <container>` says which) -- they
# only exist for people on the host; everything in here reaches a stack by
# container name.

_instance_root="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"

if [ -z "${DEV_ID+x}" ]; then
    case "$_instance_root" in
        */.worktrees/*) DEV_ID="$(basename "$_instance_root")" ;;
        *) DEV_ID="" ;;
    esac
fi
DEV_ID="$(printf '%s' "$DEV_ID" | tr 'A-Z' 'a-z' | sed 's/[^a-z0-9_-]/-/g')"

if [ -n "$DEV_ID" ]; then
    export COMPOSE_PROJECT_NAME="wsfs-aitutor-$DEV_ID"
    export AI_TUTOR_BACKEND_CONTAINER="wsfs-aitutor-backend-$DEV_ID"
    export AI_TUTOR_DB_CONTAINER="wsfs-aitutor-db-$DEV_ID"
    export AI_TUTOR_API_CONTAINER="wsfs-aitutor-api-$DEV_ID"
    export AI_TUTOR_HOCUSPOCUS_CONTAINER="wsfs-aitutor-hocuspocus-$DEV_ID"
    export AI_TUTOR_EPHEMERAL_DB_CONTAINER="wsfs-aitutor-ephemeral-db-$DEV_ID"
    export AI_TUTOR_BACKEND_PORTS="127.0.0.1::80"
    export AI_TUTOR_DB_PORTS="127.0.0.1::5432"
    export AI_TUTOR_HOCUSPOCUS_PORTS="127.0.0.1::1234"
else
    export COMPOSE_PROJECT_NAME="wsfs-aitutor"
    export AI_TUTOR_BACKEND_CONTAINER="wsfs-aitutor-backend"
    export AI_TUTOR_DB_CONTAINER="wsfs-aitutor-db"
    export AI_TUTOR_API_CONTAINER="wsfs-aitutor-api"
    export AI_TUTOR_HOCUSPOCUS_CONTAINER="wsfs-aitutor-hocuspocus"
    export AI_TUTOR_EPHEMERAL_DB_CONTAINER="wsfs-aitutor-ephemeral-db"
    export AI_TUTOR_BACKEND_PORTS="8001:80"
    export AI_TUTOR_DB_PORTS="5556:5432"
    export AI_TUTOR_HOCUSPOCUS_PORTS="127.0.0.1:1234:1234"
fi
export DEV_ID
