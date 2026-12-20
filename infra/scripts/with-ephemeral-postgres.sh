#!/usr/bin/env bash
# Preserve the caller's Bun preference and the original ~/.bun/bin fallback.
export PATH="$PATH:$HOME/.bun/bin"
exec bun --no-env-file "$(dirname "${BASH_SOURCE[0]}")/../../ts-stack/scripts/stack/index.ts" with-ephemeral-postgres "$@"
