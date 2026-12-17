#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:/opt/homebrew/opt/postgresql@16/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

echo "=== Matrix Agent macOS Environment Bootstrap ==="

mkdir -p "$HOME/Library/Logs/matrix-agent"

# 1. Bun
if ! command -v bun >/dev/null 2>&1; then
  echo "[1/4] Installing Bun..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
else
  echo "[1/4] Bun already installed: $(bun --version)"
fi

# 2. PostgreSQL 16 + pgvector
if ! command -v psql >/dev/null 2>&1; then
  echo "[2/4] Installing PostgreSQL 16 and pgvector via Homebrew..."
  brew install postgresql@16 pgvector
  brew services start postgresql@16
  export PATH="/opt/homebrew/opt/postgresql@16/bin:$PATH"
else
  echo "[2/4] PostgreSQL detected: $(psql --version)"
  brew services start postgresql@16 >/dev/null 2>&1 || true
fi

# Wait briefly for PostgreSQL socket to become ready
for i in $(seq 1 15); do
  if pg_isready -q 2>/dev/null; then
    break
  fi
  sleep 1
done

# 2.5 Ensure pgvector extension is built for PostgreSQL 16 (Homebrew bottle may only bundle newer PG versions)
PG16_EXT_DIR="/opt/homebrew/opt/postgresql@16/share/postgresql@16/extension"
PGVECTOR_VERSION="1.0.0"
if [ ! -f "$PG16_EXT_DIR/vector.control" ] || ! grep -q "default_version = '$PGVECTOR_VERSION'" "$PG16_EXT_DIR/vector.control"; then
  echo "[2.5/4] Building pgvector v$PGVECTOR_VERSION from source for PostgreSQL 16..."
  rm -rf /tmp/pgvector-build
  git clone --depth 1 --branch "v$PGVECTOR_VERSION" https://github.com/pgvector/pgvector.git /tmp/pgvector-build
  make -C /tmp/pgvector-build PG_CONFIG=/opt/homebrew/opt/postgresql@16/bin/pg_config
  make -C /tmp/pgvector-build PG_CONFIG=/opt/homebrew/opt/postgresql@16/bin/pg_config install
  rm -rf /tmp/pgvector-build
fi

# 3. Create database & run init SQL
if ! psql -lqt | cut -d \| -f 1 | grep -qw omni_agent; then
  echo "[3/4] Creating omni_agent database..."
  createdb omni_agent
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
echo "[3/4] Applying 001_init.sql..."
psql -d omni_agent -v ON_ERROR_STOP=1 -f "$SCRIPT_DIR/../postgres/001_init.sql"
echo "[3/4] Applying incremental migrations..."
for migration in \
  "$SCRIPT_DIR/../postgres/002_phase3_perf_indexes.sql" \
  "$SCRIPT_DIR/../postgres/003_message_client_request_id_unique.sql"; do
  if [ -f "$migration" ]; then
    psql -d omni_agent -v ON_ERROR_STOP=1 -f "$migration"
  fi
done

# 4. Native MLX Swift server (text / VLM / embeddings)
echo "[4/4] Building native MLX Swift inference server..."
if bash "$SCRIPT_DIR/build-mlx-swift.sh"; then
  echo "[4/4] MLX Swift server is ready."
else
  echo "[4/4] ⚠ MLX Swift server build failed; text/VLM/embeddings will be unavailable."
fi

# 4.5 Python / uv environment for the remaining FLUX 3 image-generation service
INFRA_DIR="$SCRIPT_DIR/.."
if command -v uv >/dev/null 2>&1; then
  echo "[4.5/4] uv detected: $(uv --version)"
  if [ "${MATRIX_BOOTSTRAP_UV_SYNC:-0}" = "1" ]; then
    echo "      Syncing imagegen virtualenv at $INFRA_DIR/.venv..."
    uv sync --project "$INFRA_DIR" --extra imagegen
  else
    echo "      Run 'uv sync --project infra --extra imagegen' to provision the FLUX 3 imagegen environment."
  fi
else
  echo "[4.5/4] uv not found; install uv or pip3 install -r infra/mlx-imagegen/requirements.txt for FLUX 3 images."
fi

echo "=== Bootstrap complete ==="
echo "To register launchd daemons (renders path templates for this machine):"
echo "  ./infra/scripts/install-launchd.sh"
