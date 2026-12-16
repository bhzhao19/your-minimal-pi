#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BACKUP_ROOT="$TARGET/.your-minimal-pi-backup"
TIMESTAMP="$(date +%Y%m%d%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/$TIMESTAMP"

FILES=(SYSTEM.md agents.json keybindings.json)
EXTENSIONS=(agent.ts questionnaire.ts tps.ts web.ts)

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

# Install settings.json by merging: repo values win, except machine-specific
# keys (provider/model selection, packages, defaultTools) which are preserved
# from the target when present. Custom extension entries also survive; only
# builtin toggles for the four excluded builtins are dropped from the target.
install_settings() {
  local shipped="$SCRIPT_DIR/settings.json"
  local target_file="$TARGET/settings.json"
  if [[ ! -f "$shipped" ]]; then
    echo "error: missing $shipped" >&2
    exit 1
  fi
  backup_if_exists "settings.json"
  if [[ -f "$target_file" ]] && command -v python3 >/dev/null 2>&1; then
    python3 - "$shipped" "$target_file" <<'PY'
import json, shutil, sys

shipped_path, target_path = sys.argv[1], sys.argv[2]
try:
    shipped = json.load(open(shipped_path))
    target = json.load(open(target_path))
except Exception as exc:
    print(f"warning: could not merge settings ({exc}); copying shipped settings.json as-is", file=sys.stderr)
    shutil.copyfile(shipped_path, target_path)
    raise SystemExit(0)

merged = dict(target)
merged.update(shipped)
for key in ("defaultProvider", "defaultModel", "enabledModels", "packages", "defaultTools"):
    if key in target:
        merged[key] = target[key]

excluded_builtins = ("builtin:mcp", "builtin:llama.cpp", "builtin:codemode", "builtin:tool-search")
def is_excluded_builtin_toggle(value):
    return isinstance(value, str) and any(value.lstrip("+-").startswith(b) for b in excluded_builtins)

extensions = list(shipped.get("extensions", []))
for entry in target.get("extensions", []) if isinstance(target.get("extensions", []), list) else []:
    if not is_excluded_builtin_toggle(entry) and entry not in extensions:
        extensions.append(entry)
merged["extensions"] = extensions

with open(target_path, "w") as fh:
    json.dump(merged, fh, indent=2)
    fh.write("\n")
print("settings.json merged (target provider/model/packages/defaultTools preserved)")
PY
  else
    cp "$shipped" "$target_file"
  fi
}

install_settings
for file in "${FILES[@]}"; do
  install_file "$file"
done
for file in "${EXTENSIONS[@]}"; do
  install_file "extensions/$file"
done

echo "Installed your-minimal-pi configuration into $TARGET"
echo "Previous files (if any) backed up to: $BACKUP_DIR"
echo "Restart pi or run /reload to load it. Run ./uninstall.sh to revert."
