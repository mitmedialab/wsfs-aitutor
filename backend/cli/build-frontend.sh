#!/bin/bash

# Build the frontend for production and put it where backend/cli/prod.sh
# serves it from: backend/static. See DEPLOY.md.
#
#   ./backend/cli/build-frontend.sh            build it in a Node container
#   ./backend/cli/build-frontend.sh --local    ... with this machine's node
#   ./backend/cli/build-frontend.sh --into <dir>   put it in <dir> instead
#
# The container is the default because it is the Node the project is
# developed with (NODE_IMAGE), whatever this host has. Its packages are kept
# in a docker volume (wsfs-aitutor-frontend-modules), so the checkout's own
# frontend/node_modules is left alone and a second build installs nothing new.
#
# A running backend serves the new build at once: the files are replaced in
# the folder it mounts. Pages already open are offered a refresh.
#
# The build is the one part of a deployment that needs much memory: about
# 3 GB for a minute or two, without source maps, which it leaves out unless
# SOURCEMAP=true (then about 4.5 GB). Where the host has too little, build on
# another machine and copy the folder over (DEPLOY.md, "Building the
# frontend elsewhere").

set -euo pipefail

REPO_DIR="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
INTO="$REPO_DIR/backend/static"
NODE_IMAGE="${NODE_IMAGE:-node:24-bookworm-slim}"
# The heap the build may use, in MB. Raise it if the build runs out.
BUILD_HEAP_MB="${BUILD_HEAP_MB:-4096}"
export SOURCEMAP="${SOURCEMAP:-false}"
LOCAL=0

while [ $# -gt 0 ]; do
    case "$1" in
        --local) LOCAL=1; shift ;;
        --into) INTO="$2"; shift 2 ;;
        -h|--help) sed -n '3,22p' "$0" | sed 's/^# \?//'; exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done

COMMIT="$(git -C "$REPO_DIR" rev-parse --short HEAD)$(git -C "$REPO_DIR" diff --quiet HEAD -- frontend || echo ' (with changes)')"

if [ "$LOCAL" -eq 1 ]; then
    (cd "$REPO_DIR/frontend" && npm ci --no-audit --no-fund)
    NODE_OPTIONS="--max-old-space-size=$BUILD_HEAP_MB" "$REPO_DIR/build-static-frontend.sh"
else
    # As root inside, for the volume's sake; what it writes in the checkout
    # is handed back to this user at the end.
    docker run --rm \
        -v "$REPO_DIR:/repo" \
        -v wsfs-aitutor-frontend-modules:/repo/frontend/node_modules \
        -w /repo \
        -e NODE_OPTIONS="--max-old-space-size=$BUILD_HEAP_MB" \
        -e SOURCEMAP \
        -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
        "$NODE_IMAGE" \
        bash -c '
            set -euo pipefail
            trap "chown -R \"\$HOST_UID:\$HOST_GID\" frontend/build frontend/.svelte-kit frontend/.go-kernel frontend/src/lib/kernels/go frontend/.rust-kernel frontend/src/lib/kernels/rust/toolchain frontend/static/rust-crates combined 2>/dev/null || true" EXIT
            # The image has no root certificates but those inside Node, and `go`
            # needs some to download what the Go kernel is built from.
            if [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
                mkdir -p /etc/ssl/certs
                node -p "tls.rootCertificates.join(\"\\n\")" > /etc/ssl/certs/ca-certificates.crt
            fi
            (cd frontend && npm ci --no-audit --no-fund --loglevel=error)
            ./build-static-frontend.sh
        '
fi

# Replace the folder's contents, not the folder: the running backend mounts
# it, and would keep serving a folder swapped out from under it. The new
# files go in first and the old ones come out after, so no page is missing
# in between.
#
# A page opened before this goes on asking for its own build's files, the
# first time it opens a notebook, say. Those have names no other build uses
# (_app/immutable), and stay for KEEP_DAYS after the build that replaced them.
# When that was is their modification time, set here: BUILD_FILES names the
# files of the build in place, so one it doesn't name was replaced earlier.
KEEP_DAYS=7
NEW="$REPO_DIR/combined"
FILES="$INTO/BUILD_FILES"
mkdir -p "$INTO"
cp -a "$NEW/." "$INTO/"
(cd "$INTO" && find . -type f ! -name BUILD_INFO ! -name BUILD_FILES) | while IFS= read -r file; do
    if [ -e "$NEW/$file" ]; then continue; fi
    if [[ "$file" == ./_app/immutable/* ]]; then
        if [ ! -e "$FILES" ] || grep -qxF -- "$file" "$FILES"; then touch "$INTO/$file"; fi
        if [ -n "$(find "$INTO/$file" -mtime "-$KEEP_DAYS")" ]; then continue; fi
    fi
    rm -f "$INTO/$file"
done
(cd "$NEW" && find . -type f) > "$FILES"
find "$INTO" -mindepth 1 -type d -empty -delete
rm -rf "${NEW:?}"
cat > "$INTO/BUILD_INFO" <<INFO
commit: $COMMIT
built:  $(date -u '+%Y-%m-%d %H:%M UTC')
INFO

echo "The frontend is in $INTO ($(du -sh "$INTO" | cut -f1))."
