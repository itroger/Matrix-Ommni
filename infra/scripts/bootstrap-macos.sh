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
if [ ! -f "$PG16_EXT_DIR/vector.control" ]; then
  echo "[2.5/4] Building pgvector v0.8.0 from source for PostgreSQL 16..."
  rm -rf /tmp/pgvector-build
  git clone --depth 1 --branch v0.8.0 https://github.com/pgvector/pgvector.git /tmp/pgvector-build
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

# 4. Python / uv environment for local MLX services (preserves existing HF cache)
INFRA_DIR="$SCRIPT_DIR/.."
if command -v uv >/dev/null 2>&1; then
  echo "[4/4] uv detected: $(uv --version)"
  if [ "${MATRIX_BOOTSTRAP_UV_SYNC:-0}" = "1" ]; then
    echo "      Syncing isolated MLX virtualenv at $INFRA_DIR/.venv..."
    uv sync --project "$INFRA_DIR" --extra all
  else
    echo "      Run 'uv sync --project infra --extra all' to provision the isolated MLX virtualenv."
  fi
fi

PYTHON_BIN="$INFRA_DIR/.venv/bin/python"
if [ ! -x "$PYTHON_BIN" ]; then
  PYTHON_BIN="$(command -v python3)"
fi

if ! "$PYTHON_BIN" -c "import mlx_lm" >/dev/null 2>&1; then
  echo "[4/4] mlx-lm not detected in $PYTHON_BIN. Install via: uv sync --project infra --extra all (or pip3 install mlx-lm)"
else
  echo "[4/4] mlx-lm is installed ($PYTHON_BIN)."
fi

if ! "$PYTHON_BIN" -c "import mlx_embeddings" >/dev/null 2>&1; then
  echo "[4/4] mlx-embeddings not detected in $PYTHON_BIN. Install via: uv sync --project infra --extra all (or pip3 install mlx-embeddings)"
else
  echo "[4/4] mlx-embeddings is installed ($PYTHON_BIN)."
fi

echo "=== Bootstrap complete ==="
echo "To register launchd daemons (renders path templates for this machine):"
echo "  ./infra/scripts/install-launchd.sh"
