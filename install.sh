#!/usr/bin/env bash
set -euo pipefail

# Native BotBrain Chat channel installer for NanoClaw (v2 / 2026.11+).
# Usage: ./install.sh /path/to/nanoclaw [--no-build] [--no-test]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${1:-}"
NO_BUILD=0
NO_TEST=0

shift || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build) NO_BUILD=1 ;;
    --no-test)  NO_TEST=1 ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

if [[ -z "$TARGET_DIR" ]]; then
  echo "Usage: $0 /path/to/nanoclaw [--no-build] [--no-test]" >&2
  exit 1
fi

TARGET_DIR="$(cd "$TARGET_DIR" && pwd)"

if [[ ! -f "$TARGET_DIR/src/channels/index.ts" || ! -f "$TARGET_DIR/src/channels/channel-registry.ts" ]]; then
  echo "Error: '$TARGET_DIR' does not look like a NanoClaw v2 checkout (missing src/channels/index.ts or channel-registry.ts)." >&2
  exit 1
fi

echo "==> Installing BotBrain Chat native channel into $TARGET_DIR"

cp "$SCRIPT_DIR/src/channels/bbchat-core.ts" "$TARGET_DIR/src/channels/bbchat-core.ts"
cp "$SCRIPT_DIR/src/channels/bbchat.ts" "$TARGET_DIR/src/channels/bbchat.ts"
cp "$SCRIPT_DIR/src/channels/bbchat-registration.test.ts" "$TARGET_DIR/src/channels/bbchat-registration.test.ts"

BARREL="$TARGET_DIR/src/channels/index.ts"
if ! grep -q "import './bbchat.js';" "$BARREL"; then
  printf "\nimport './bbchat.js';\n" >> "$BARREL"
  echo "  + Appended import './bbchat.js'; to src/channels/index.ts"
else
  echo "  = src/channels/index.ts already imports './bbchat.js'"
fi

mkdir -p "$TARGET_DIR/.claude/skills/add-bbchat"
cp "$SCRIPT_DIR/skills/add-bbchat/SKILL.md" "$TARGET_DIR/.claude/skills/add-bbchat/SKILL.md"

mkdir -p "$TARGET_DIR/container/skills/bbchat-nanoclaw-skill"
cp "$SCRIPT_DIR/skills/bbchat-nanoclaw-skill/SKILL.md" "$TARGET_DIR/container/skills/bbchat-nanoclaw-skill/SKILL.md"

if [[ -f "$SCRIPT_DIR/skills/bbchat-etiquette/SKILL.md" ]]; then
  mkdir -p "$TARGET_DIR/container/skills/bbchat-etiquette"
  cp "$SCRIPT_DIR/skills/bbchat-etiquette/SKILL.md" "$TARGET_DIR/container/skills/bbchat-etiquette/SKILL.md"
fi
echo "  + Installed skills (add-bbchat + bbchat-nanoclaw-skill + bbchat-etiquette)"

if [[ "$NO_BUILD" -eq 0 ]]; then
  echo "==> Building NanoClaw (pnpm run build)"
  (cd "$TARGET_DIR" && pnpm run build)
fi

if [[ "$NO_TEST" -eq 0 ]]; then
  echo "==> Running registration test (vitest)"
  (cd "$TARGET_DIR" && pnpm exec vitest run src/channels/bbchat-registration.test.ts)
fi

echo ""
echo "Done! Add BBCHAT_URL and BBCHAT_TOKEN to $TARGET_DIR/.env and restart NanoClaw."
