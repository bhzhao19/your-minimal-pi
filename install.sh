#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BACKUP_ROOT="$TARGET/.your-minimal-pi-backup"
TIMESTAMP="$(date +%Y%m%d%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/$TIMESTAMP"

FILES=(settings.json SYSTEM.md agents.json keybindings.json)
EXTENSIONS=(agent.ts questionnaire.ts tps.ts)

mkdir -p "$TARGET/extensions" "$BACKUP_DIR/extensions"

backup_if_exists() {
  local rel="$1"
  if [[ -e "$TARGET/$rel" ]]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$rel")"
    cp -p "$TARGET/$rel" "$BACKUP_DIR/$rel"
  fi
}

install_file() {
  local rel="$1"
  if [[ ! -f "$SCRIPT_DIR/$rel" ]]; then
    echo "error: missing $SCRIPT_DIR/$rel" >&2
    exit 1
  fi
  backup_if_exists "$rel"
  cp "$SCRIPT_DIR/$rel" "$TARGET/$rel"
}

for file in "${FILES[@]}"; do
  install_file "$file"
done
for file in "${EXTENSIONS[@]}"; do
  install_file "extensions/$file"
done

echo "Installed your-minimal-pi configuration into $TARGET"
echo "Previous files (if any) backed up to: $BACKUP_DIR"
echo "Restart pi or run /reload to load it. Run ./restore.sh to revert."
