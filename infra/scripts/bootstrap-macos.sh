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
psql -d omni_agent -f "$SCRIPT_DIR/../postgres/001_init.sql"

# 4. mlx-lm / mlx-embeddings check
if ! python3 -c "import mlx_lm" >/dev/null 2>&1; then
  echo "[4/4] mlx-lm not detected in default python3. Install via: pip3 install mlx-lm"
else
  echo "[4/4] mlx-lm is installed."
fi

if ! python3 -c "import mlx_embeddings" >/dev/null 2>&1; then
  echo "[4/4] mlx-embeddings not detected. Install via: pip3 install mlx-embeddings"
else
  echo "[4/4] mlx-embeddings is installed."
fi

echo "=== Bootstrap complete ==="
echo "To register launchd daemons:"
echo "  cp infra/launchd/com.matrix-agent.*.plist ~/Library/LaunchAgents/"
echo "  launchctl load ~/Library/LaunchAgents/com.matrix-agent.mlx-lm.plist"
echo "  launchctl load ~/Library/LaunchAgents/com.matrix-agent.server.plist"
