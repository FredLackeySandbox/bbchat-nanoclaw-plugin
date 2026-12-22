#!/usr/bin/env bash
set -euo pipefail

cd /app/nanoclaw

# Persistent per-agent volume mounted at /agent-data
DATA_ROOT="/agent-data"
mkdir -p "$DATA_ROOT/data" "$DATA_ROOT/groups" "$DATA_ROOT/store" "$DATA_ROOT/logs"

# Wire NanoClaw's standard directories to persistent volume
rm -rf /app/nanoclaw/data /app/nanoclaw/groups /app/nanoclaw/store /app/nanoclaw/logs
ln -s "$DATA_ROOT/data" /app/nanoclaw/data
ln -s "$DATA_ROOT/groups" /app/nanoclaw/groups
ln -s "$DATA_ROOT/store" /app/nanoclaw/store
ln -s "$DATA_ROOT/logs" /app/nanoclaw/logs

if [[ -f "$DATA_ROOT/.env" ]]; then
  ln -sf "$DATA_ROOT/.env" /app/nanoclaw/.env
fi

AGENT_FOLDER="${NANOCLAW_AGENT_FOLDER:-main}"
AGENT_NAME="${NANOCLAW_AGENT_NAME:-NanoClaw Agent}"
GROUP_DIR="$DATA_ROOT/groups/$AGENT_FOLDER"
mkdir -p "$GROUP_DIR"

# Seed persona CLAUDE.md if provided via mount or env
if [[ -f "$DATA_ROOT/CLAUDE.md" && ! -f "$GROUP_DIR/CLAUDE.md" ]]; then
  cp "$DATA_ROOT/CLAUDE.md" "$GROUP_DIR/CLAUDE.md"
fi

# Mark this container image's version/commit/tree as sanctioned in NanoClaw's upgrade state
pnpm exec tsx scripts/upgrade-state.ts set >/dev/null 2>&1 || true

# Run NanoClaw migrations and ensure the default agent_group exists before booting host
node --input-type=module - <<'EOF'
import { CENTRAL_DB_PATH } from './dist/config.js';
import { closeDb, initDb } from './dist/db/connection.js';
import { runMigrations } from './dist/db/migrations/index.js';
import { createAgentGroup, getAgentGroupByFolder } from './dist/db/agent-groups.js';

const folder = (process.env.NANOCLAW_AGENT_FOLDER || 'main').trim();
const name = (process.env.NANOCLAW_AGENT_NAME || 'NanoClaw Agent').trim();

const db = await initDb(CENTRAL_DB_PATH, { role: 'host' });
await runMigrations(db, undefined, { mode: 'auto' });

const existing = await getAgentGroupByFolder(folder);
if (!existing) {
  await createAgentGroup({
    id: `ag-${folder}`,
    name,
    folder,
    agent_provider: 'claude',
    created_at: new Date().toISOString(),
  });
  console.log(`[boot-agent] Created NanoClaw agent_group id=ag-${folder} name="${name}" folder="${folder}"`);
} else {
  console.log(`[boot-agent] Existing NanoClaw agent_group id=${existing.id} name="${existing.name}"`);
}
await closeDb();
EOF

exec node dist/index.js
