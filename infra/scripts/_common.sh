#!/usr/bin/env bash
# Compatibility entry for Bash callers and existing shell-form .env files.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
export PATH="$HOME/.bun/bin:$HOME/.opencode/bin:$HOME/.local/bin:/opt/homebrew/opt/postgresql@19/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [[ "$1" != down && "$1" != build-webview && -f "$ROOT_DIR/.env" ]]; then
  set -a
  source "$ROOT_DIR/.env"
  set +a
fi
exec bun --no-env-file "$SCRIPT_DIR/../../ts-stack/scripts/stack/index.ts" "$@"
