#!/usr/bin/env bash
# Render the launchd plist templates (infra/launchd/*.plist, which use
# __REPO_ROOT__ / __BUN_BIN__ / __HOME__ placeholders so the repo never
# hardcodes a machine-specific path) into ~/Library/LaunchAgents, then
# (re)load the agents.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
LAUNCHD_SRC_DIR="$SCRIPT_DIR/../launchd"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"

if command -v bun >/dev/null 2>&1; then
  BUN_BIN="$(command -v bun)"
else
  BUN_BIN="$HOME/.bun/bin/bun"
fi

mkdir -p "$LAUNCH_AGENTS_DIR"

render() {
  local name="$1"
  local src="$LAUNCHD_SRC_DIR/$name"
  local dest="$LAUNCH_AGENTS_DIR/$name"
  # `|` sed delimiter: paths contain `/` but never `|`, `&` or backslash.
  sed \
    -e "s|__REPO_ROOT__|$REPO_ROOT|g" \
    -e "s|__BUN_BIN__|$BUN_BIN|g" \
    -e "s|__HOME__|$HOME|g" \
    "$src" > "$dest"
  echo "✓ Installed $dest"
}

for plist in com.matrix-agent.server.plist com.matrix-agent.mlx-lm.plist; do
  render "$plist"
  launchctl unload "$LAUNCH_AGENTS_DIR/$plist" >/dev/null 2>&1 || true
  launchctl load "$LAUNCH_AGENTS_DIR/$plist"
done

echo "=== launchd agents installed and loaded ==="
echo "Server log: tail -f ~/Library/Logs/matrix-agent/agent-server.stderr.log"
