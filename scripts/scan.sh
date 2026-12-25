#!/usr/bin/env bash
# The scan that keeps student data and secrets out of this public repository.
#
# It runs in four places, and must pass in all of them:
#   - the pre-commit hook   scripts/scan.sh staged          (every file the commit will hold)
#   - the commit-msg hook   scripts/scan.sh message <file>  (the message)
#   - the pre-push hook     scripts/scan.sh push <remote>   (every commit being pushed, and its tree)
#   - CI, on every push and pull request: scripts/scan.sh history
#
# Install the hooks once per clone with scripts/install-hooks.sh.
#
# Other modes, for use by hand:
#   scripts/scan.sh tree [<rev>]          every file at <rev> (HEAD by default)
#   scripts/scan.sh commits <rev-args>    every commit `git log <rev-args>` selects
#   scripts/scan.sh history --report      everything, listing what scan-allow.txt lets through
#
# Add --show to see what matched (hidden by default, but for institution names
# and what is wrong with a file, so CI logs never repeat a secret).
#
# Exceptions live in scripts/scan-allow.txt, one per line, each with its reason.
# What the scan checks for is described at the top of scripts/scan.py.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v python3 >/dev/null 2>&1; then
  echo "scan: python3 is required" >&2
  exit 2
fi
if ! command -v gitleaks >/dev/null 2>&1; then
  echo "scan: gitleaks is required: https://github.com/gitleaks/gitleaks#installing" >&2
  exit 2
fi

exec python3 -I "$here/scan.py" "$@"
