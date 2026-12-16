#!/bin/bash
# Installs a .vsix into the editor this terminal belongs to: VS Code, VSCodium
# or Cursor, on the desktop or as a remote / dev-container server.
#
#   ./install.sh backend-tests.vsix
#   EDITOR_CLI=/path/to/code ./install.sh backend-tests.vsix   # name the editor's CLI
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: $0 <file.vsix>" >&2; exit 2; }
VSIX="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"

# A remote server's own CLI, for a terminal that is not the editor's (where
# `code` or `codium` is on PATH already).
remote_cli() {
    ls -d "$HOME"/.vscode-server/bin/*/bin/remote-cli/code \
        "$HOME"/.vscodium-server/bin/*/bin/remote-cli/codium \
        "$HOME"/.cursor-server/bin/*/bin/remote-cli/cursor \
        /opt/*/editor/bin/remote-cli/* 2>/dev/null | head -1 || true
}

for cli in "${EDITOR_CLI:-}" code codium cursor "$(remote_cli)"; do
    [ -n "$cli" ] || continue
    if command -v "$cli" >/dev/null 2>&1 && "$cli" --version >/dev/null 2>&1; then
        "$cli" --install-extension "$VSIX" --force
        echo "Installed. Reload the window (Developer: Reload Window) to pick it up."
        exit 0
    fi
done
echo "No editor CLI found; install $VSIX from the Extensions view (... > Install from VSIX)," >&2
echo "or name the CLI: EDITOR_CLI=/path/to/code $0 $1" >&2
exit 1
