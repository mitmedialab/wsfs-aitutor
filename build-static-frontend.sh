#!/bin/bash

# Build the frontend and lay it out the way the production host serves it.
#
#   ./build-static-frontend.sh
#
# Produces `combined/` at the repo root -- the one SvelteKit app in
# `frontend/`, built for the site root, as it is:
#
#   combined/
#     index.html          the landing page (`src/routes/+page.svelte`)
#     app/                the workspace, taking `?activity=`
#     login/ admin/       the sign-in and admin pages
#     _app/               every page's scripts, styles and workers, most of
#                         them compressed too, beside the file itself
#     pyright.worker.js   the editor's language server, and
#     coi-serviceworker.js  the kernel's isolation shim, both at the root
#
# Options:
#   --skip-build    lay out `combined/` from a build that is already there
#   -h, --help      this text

set -euo pipefail

# This script sits at the top of the checkout. (Not asked of git: the
# frontend is also built in a container that has none, by
# backend/cli/build-frontend.sh.)
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_DIR"

BUILD="frontend/build"   # `pages: "build"` in frontend/vite.config.ts
OUT="combined"

SKIP_BUILD=0
while [ $# -gt 0 ]; do
    case "$1" in
        --skip-build) SKIP_BUILD=1; shift ;;
        -h|--help) sed -n '3,21p' "$0" | sed 's/^# \?//'; exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done

if [ "$SKIP_BUILD" -eq 0 ]; then
    # Cleared first, so that a build which fails half way cannot leave last
    # week's files to be picked up and shipped as though they were this one's.
    rm -rf "$BUILD"

    echo "Building the frontend…"

    # The log is kept and shown only on failure: a vite build is a thousand
    # lines of chunk sizes, and the one that matters is the last.
    LOG="$(mktemp)"
    trap 'rm -f "$LOG"' EXIT

    if ! ( cd frontend && npm run build ) >"$LOG" 2>&1; then
        echo "--- frontend build FAILED ---" >&2
        cat "$LOG" >&2
        exit 1
    fi
    echo "  frontend: ok"
fi

if [ ! -d "$BUILD" ]; then
    echo "Expected a build at $BUILD and found none." >&2
    exit 1
fi

# CHECKED, because each of these is an address somebody has bookmarked or a
# server redirects to (`/login` is `login_page` in backend/routes/auth.py),
# and a build that quietly lost one would deploy without complaint.
for page in index.html app/index.html login/index.html admin/index.html; do
    if [ ! -f "$BUILD/$page" ]; then
        echo "The build has no $page -- not laying it out." >&2
        exit 1
    fi
done
# The tests are not in it. Component tests are `{#snippet}`s inside the
# components, which sweater-vest's plugin removes before Svelte compiles them;
# the pages that run them (`/vests`, `src/routes/vests/`) are renamed out of
# SvelteKit's sight for the length of `npm run build`; the namespace tests in
# `src/lib/wsfs/` are types, erased like any other. A build made some other
# way, or a plugin that stopped doing its job, would carry them -- so the
# script looks for what each leaves behind (the pocket helper and harness of
# a generated test, the DSL modules, the in-source collector, the page) in
# the code it would ship. Source maps are left out of the search: they map
# back to the files as written, tests and all, and are never executed.
if [ -e "$BUILD/vests" ] || grep -rqsE --exclude='*.map' \
    "__pocket|__harness|__sweater-vest|createHarness|dsl\.import\.meta\.vitest|import\.meta\.vitest|\.vest\.svelte|namespace\.test" \
    "$BUILD"; then
    echo "The build has test code or the test pages in it -- not laying it out." >&2
    exit 1
fi

node frontend/config/precompress.js "$BUILD"

echo "Assembling $OUT/…"

rm -rf "$OUT"
mv "$BUILD" "$OUT"

echo
echo "Built $OUT/ ($(du -sh "$OUT" | cut -f1))"
