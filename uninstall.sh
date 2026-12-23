#!/usr/bin/env bash
set -euo pipefail

TARGET="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BACKUP_ROOT="$TARGET/.your-minimal-pi-backup"
TIMESTAMP="$(date +%Y%m%d%H%M%S)"
# Pre-uninstall snapshots live under a dot-directory so the "latest backup"
# lookup below only ever sees real install backups (numeric names).
SNAPSHOT_DIR="$BACKUP_ROOT/.snapshots/$TIMESTAMP"
STATE_FILE="$TARGET/.your-minimal-pi-state.json"
EXT_NS_DIR="extensions/your-minimal-pi"

SHARED_FILES=(settings.json SYSTEM.md agents.json keybindings.json)
EXTENSIONS=(agent.ts context.ts display.ts loop.ts questionnaire.ts web.ts)

# --- state helpers (mirrors install.sh) --------------------------------------

STATE_TMP="$(mktemp "${TMPDIR:-/tmp}/ymp-state.XXXXXX")"
trap 'rm -f "$STATE_TMP"' EXIT
HAS_STATE=0

sha256_of_file() {
  local path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$path" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$path" | awk '{print $1}'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$path"
  else
    echo ""
  fi
}

load_state() {
  [[ -f "$STATE_FILE" ]] || return 0
  if ! command -v python3 >/dev/null 2>&1; then
    echo "warning: python3 not found; cannot read $STATE_FILE (falling back to backup-based uninstall)" >&2
    return 0
  fi
  if python3 - "$STATE_FILE" > "$STATE_TMP" <<'PY'
import json, sys
try:
    data = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)
for relpath, digest in (data.get("files") or {}).items():
    print(f"{digest}\t{relpath}")
PY
  then
    HAS_STATE=1
  else
    echo "warning: could not parse $STATE_FILE; falling back to backup-based uninstall" >&2
    : > "$STATE_TMP"
  fi
}

state_hash_of() {
  awk -F '\t' -v r="$1" '$2 == r { print $1; exit }' "$STATE_TMP"
}

state_has() {
  awk -F '\t' -v r="$1" '$2 == r { found=1 } END { exit(found ? 0 : 1) }' "$STATE_TMP"
}

load_state

# Latest install backup: numeric timestamp directories only.
LATEST=""
if [[ -d "$BACKUP_ROOT" ]]; then
  LATEST="$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' | sort | tail -n 1)"
fi

if [[ "$HAS_STATE" -eq 0 && -z "$LATEST" ]]; then
  echo "error: no installation state or backup found under $TARGET; nothing to uninstall" >&2
  exit 1
fi

# --- pre-uninstall snapshot ---------------------------------------------------
# Copy the current owned files aside first so nothing (including edits made
# after installing) is ever lost by restoring an older backup over them.

snapshot_if_exists() {
  local rel="$1"
  if [[ -e "$TARGET/$rel" ]]; then
    mkdir -p "$SNAPSHOT_DIR/$(dirname "$rel")"
    cp -p "$TARGET/$rel" "$SNAPSHOT_DIR/$rel"
  fi
}

snapshot_current() {
  local rel f
  for rel in "${SHARED_FILES[@]}"; do
    snapshot_if_exists "$rel"
  done
  for f in "${EXTENSIONS[@]}"; do
    snapshot_if_exists "$EXT_NS_DIR/$f"
    snapshot_if_exists "extensions/$f"
  done
  snapshot_if_exists "$EXT_NS_DIR/package.json"
  echo "Current configuration snapshotted to: $SNAPSHOT_DIR"
}

# --- shared files ---------------------------------------------------------------
# Restored wholesale from the latest install backup (state before the last
# install), as before. When there is no backup to restore from, the file is
# removed only if it is still exactly what we installed.

restore_file() {
  local rel="$1"
  if [[ -e "$LATEST/$rel" ]]; then
    mkdir -p "$TARGET/$(dirname "$rel")"
    cp -p "$LATEST/$rel" "$TARGET/$rel"
    echo "restored: $rel (from $LATEST)"
  else
    rm -f "$TARGET/$rel"
    echo "removed (not present before install): $rel"
  fi
}

uninstall_shared() {
  local rel="$1"
  local target_file="$TARGET/$rel"
  if [[ "$HAS_STATE" -eq 1 && -f "$target_file" ]]; then
    local recorded current
    recorded="$(state_hash_of "$rel")"
    current="$(sha256_of_file "$target_file")"
    if [[ -n "$recorded" && -n "$current" && "$current" != "$recorded" ]]; then
      echo "warning: $rel changed since it was installed; the current version is preserved in $SNAPSHOT_DIR" >&2
    fi
  fi
  if [[ -n "$LATEST" ]]; then
    restore_file "$rel"
  elif [[ "$HAS_STATE" -eq 1 && -f "$target_file" ]]; then
    local recorded current
    recorded="$(state_hash_of "$rel")"
    current="$(sha256_of_file "$target_file")"
    if [[ -n "$recorded" && "$current" == "$recorded" ]]; then
      rm -f "$target_file"
      echo "removed (no backup to restore from; file was untouched since install): $rel"
    else
      echo "warning: leaving $rel in place (no backup to restore from and it changed since install)" >&2
    fi
  fi
}

# --- extensions -----------------------------------------------------------------
# With a state file, remove only files that are still exactly what we
# installed. Modified files and extra files dropped into the namespace
# directory by someone else are left in place with a warning: uninstall
# removes only our part. Without a state file (legacy installs), fall back
# to restoring the flat extensions from the latest backup.

uninstall_extensions_scoped() {
  local rel target_file recorded current f extra
  local rels=("$EXT_NS_DIR/package.json")
  for f in "${EXTENSIONS[@]}"; do
    rels+=("$EXT_NS_DIR/$f")
  done
  for rel in "${rels[@]}"; do
    target_file="$TARGET/$rel"
    [[ -e "$target_file" ]] || continue
    recorded="$(state_hash_of "$rel")"
    current="$(sha256_of_file "$target_file")"
    if [[ -n "$recorded" && "$current" == "$recorded" ]]; then
      rm -f "$target_file"
      echo "removed: $rel"
    elif [[ -z "$recorded" ]]; then
      echo "warning: leaving $rel in place (not recorded in installer state; not ours to delete)" >&2
    else
      echo "warning: leaving $rel in place (changed since install; current version also in $SNAPSHOT_DIR)" >&2
    fi
  done
  if [[ -d "$TARGET/$EXT_NS_DIR" ]]; then
    while IFS= read -r extra; do
      rel="${extra#"$TARGET"/}"
      state_has "$rel" || echo "warning: leaving extra file $rel in place (not ours)" >&2
    done < <(find "$TARGET/$EXT_NS_DIR" -type f)
    rmdir "$TARGET/$EXT_NS_DIR" 2>/dev/null || true
  fi
}

uninstall_extensions_legacy() {
  local f
  for f in "${EXTENSIONS[@]}"; do
    if [[ -e "$TARGET/$EXT_NS_DIR/$f" ]]; then
      rm -f "$TARGET/$EXT_NS_DIR/$f"
      echo "removed (namespaced install): $EXT_NS_DIR/$f"
    fi
    restore_file "extensions/$f"
  done
  if [[ -e "$TARGET/$EXT_NS_DIR/package.json" ]]; then
    rm -f "$TARGET/$EXT_NS_DIR/package.json"
    echo "removed (namespaced install): $EXT_NS_DIR/package.json"
  fi
  rmdir "$TARGET/$EXT_NS_DIR" 2>/dev/null || true
}

# --- main -----------------------------------------------------------------------

snapshot_current

for file in "${SHARED_FILES[@]}"; do
  uninstall_shared "$file"
done

if [[ "$HAS_STATE" -eq 1 ]]; then
  uninstall_extensions_scoped
else
  uninstall_extensions_legacy
fi

if [[ -e "$STATE_FILE" ]]; then
  rm -f "$STATE_FILE"
  echo "removed installer state: $STATE_FILE"
fi

echo "Uninstalled your-minimal-pi from $TARGET"
if [[ -n "$LATEST" ]]; then
  echo "Shared files restored from backup: $LATEST"
fi
if [[ -e "$TARGET/web.json" ]]; then
  echo "Note: $TARGET/web.json (TinyFish web tool config) was left untouched; delete it manually if you no longer need it."
fi
echo "Restart pi or run /reload to load it."
