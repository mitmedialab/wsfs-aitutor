#!/usr/bin/env bash
# Points this clone's git hooks at .githooks/, so every commit and push runs scripts/scan.sh.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
git config core.hooksPath .githooks
chmod +x .githooks/* scripts/scan.sh scripts/install-hooks.sh
if ! command -v gitleaks >/dev/null 2>&1; then
  echo "Hooks installed, but gitleaks is missing, so every commit will be refused until you install it:"
  echo "  https://github.com/gitleaks/gitleaks#installing"
  exit 1
fi
echo "Hooks installed: pre-commit, commit-msg and pre-push run scripts/scan.sh."
