#!/usr/bin/env bash
set -euo pipefail

TARGET="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BACKUP_ROOT="$TARGET/.your-minimal-pi-backup"

FILES=(settings.json SYSTEM.md agents.json keybindings.json)
EXTENSIONS=(agent.ts questionnaire.ts tps.ts web.ts)

if [[ ! -d "$BACKUP_ROOT" ]]; then
  echo "error: no installation backup found under $BACKUP_ROOT" >&2
  exit 1
fi

LATEST="$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d | sort | tail -n 1)"
if [[ -z "$LATEST" ]]; then
  echo "error: no installation backup found under $BACKUP_ROOT" >&2
  exit 1
fi

restore_file() {
  local rel="$1"
  if [[ -e "$LATEST/$rel" ]]; then
    mkdir -p "$TARGET/$(dirname "$rel")"
    cp -p "$LATEST/$rel" "$TARGET/$rel"
    echo "restored: $rel"
  else
    # Did not exist before installation; remove the installed copy.
    rm -f "$TARGET/$rel"
    echo "removed (not present before install): $rel"
  fi
}

for file in "${FILES[@]}"; do
  restore_file "$file"
done
for file in "${EXTENSIONS[@]}"; do
  restore_file "extensions/$file"
done

echo "Uninstalled. Previous configuration restored from backup: $LATEST"
if [[ -e "$TARGET/web.json" ]]; then
  echo "Note: $TARGET/web.json (TinyFish web tool config) was left untouched; delete it manually if you no longer need it."
fi
echo "Restart pi or run /reload to load it."
