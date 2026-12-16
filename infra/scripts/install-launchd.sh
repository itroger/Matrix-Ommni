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
  python3 - "$src" "$dest" "$REPO_ROOT" "$BUN_BIN" "$HOME" <<'PY'
import sys
from pathlib import Path

src, dest, repo_root, bun_bin, home = sys.argv[1:6]
content = Path(src).read_text(encoding="utf-8")
content = (
    content.replace("__REPO_ROOT__", repo_root)
    .replace("__BUN_BIN__", bun_bin)
    .replace("__HOME__", home)
)
Path(dest).write_text(content, encoding="utf-8")
PY
  echo "✓ Installed $dest"
}

# The MLX launchd agent runs the native Swift server binary; make sure it is built.
bash "$SCRIPT_DIR/build-mlx-swift.sh" >/dev/null

DOMAIN="gui/$(id -u)"
for plist in com.matrix-agent.server.plist com.matrix-agent.mlx-lm.plist; do
  render "$plist"
  label="${plist%.plist}"
  launchctl bootout "${DOMAIN}/${label}" >/dev/null 2>&1 || true
  launchctl bootstrap "$DOMAIN" "$LAUNCH_AGENTS_DIR/$plist"
done

echo "=== launchd agents installed and loaded ==="
echo "Server log: tail -f ~/Library/Logs/matrix-agent/agent-server.stderr.log"
