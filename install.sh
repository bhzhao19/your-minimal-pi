#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BACKUP_ROOT="$TARGET/.your-minimal-pi-backup"
TIMESTAMP="$(date +%Y%m%d%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/$TIMESTAMP"
STATE_FILE="$TARGET/.your-minimal-pi-state.json"
EXT_NS_DIR="extensions/your-minimal-pi"

FILES=(SYSTEM.md agents.json keybindings.json)
EXTENSIONS=(agent.ts compact.ts context.ts loop.ts questionnaire.ts tps.ts web.ts)

# Files this install owns, as paths relative to $TARGET. Extensions live in a
# namespaced subdirectory so generic filenames (agent.ts, web.ts, ...) cannot
# collide with extensions installed by other scripts. The repo layout stays
# flat; only the install target is namespaced.
NEW_RELS=(settings.json "${FILES[@]}" "$EXT_NS_DIR/package.json")
for f in "${EXTENSIONS[@]}"; do
  NEW_RELS+=("$EXT_NS_DIR/$f")
done

mkdir -p "$TARGET/$EXT_NS_DIR" "$BACKUP_DIR/$EXT_NS_DIR"

# --- state file helpers ---------------------------------------------------
# State format: {"version": "<git short sha>", "installedAt": "...",
# "files": {"<rel path>": "<sha256>", ...}}. It records exactly which files
# this config owns so updates can clean up orphans, warn about drift, and
# uninstall can remove only our part. Without python3 the state cannot be
# read or written; installs then degrade to the pre-state behavior.

STATE_TMP="$(mktemp "${TMPDIR:-/tmp}/ymp-state.XXXXXX")"
trap 'rm -f "$STATE_TMP"' EXIT
HAS_STATE=0
OLD_VERSION=""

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
    echo "warning: python3 not found; cannot read $STATE_FILE (install continues without state tracking)" >&2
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
    OLD_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("version",""))' "$STATE_FILE" 2>/dev/null || true)"
  else
    echo "warning: could not parse $STATE_FILE; treating as no state (it will be rewritten)" >&2
    : > "$STATE_TMP"
  fi
}

state_hash_of() {
  awk -F '\t' -v r="$1" '$2 == r { print $1; exit }' "$STATE_TMP"
}

in_new_rels() {
  local rel="$1" candidate
  for candidate in "${NEW_RELS[@]}"; do
    [[ "$candidate" == "$rel" ]] && return 0
  done
  return 1
}

# Source (shipped) path for a target-relative owned path; empty for the
# generated extension manifest.
source_for_rel() {
  local rel="$1"
  case "$rel" in
    "$EXT_NS_DIR"/package.json) echo "" ;;
    "$EXT_NS_DIR"/*) echo "$SCRIPT_DIR/extensions/${rel##*/}" ;;
    *) echo "$SCRIPT_DIR/$rel" ;;
  esac
}

backup_if_exists() {
  local rel="$1"
  if [[ -e "$TARGET/$rel" ]]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$rel")"
    cp -p "$TARGET/$rel" "$BACKUP_DIR/$rel"
  fi
}

# --- pre-install state-aware checks (must run before overwriting) --------

# Legacy transition: installs predating the state file placed extensions
# flat in $TARGET/extensions/. If such copies still exist alongside the new
# namespaced install, pi would load both. Back them up, remove them, warn.
legacy_transition() {
  [[ "$HAS_STATE" -eq 0 ]] || return 0
  local f legacy
  for f in "${EXTENSIONS[@]}"; do
    legacy="extensions/$f"
    if [[ -e "$TARGET/$legacy" ]]; then
      echo "warning: removing legacy flat extension $legacy (backed up to $BACKUP_DIR); extensions now install into $EXT_NS_DIR/" >&2
      backup_if_exists "$legacy"
      rm -f "$TARGET/$legacy"
    fi
  done
}

# Orphan propagation: paths owned by the previous install but dropped from
# this one are removed only if untouched since we installed them; a locally
# modified orphan is left in place with a warning.
clean_orphans() {
  [[ "$HAS_STATE" -eq 1 ]] || return 0
  local old_hash rel cur_hash
  while IFS="$(printf '\t')" read -r old_hash rel; do
    [[ -n "$rel" ]] || continue
    in_new_rels "$rel" && continue
    [[ -e "$TARGET/$rel" ]] || continue
    cur_hash="$(sha256_of_file "$TARGET/$rel")"
    if [[ -n "$cur_hash" && "$cur_hash" == "$old_hash" ]]; then
      backup_if_exists "$rel"
      rm -f "$TARGET/$rel"
      echo "removed orphan (dropped from this config): $rel"
    else
      echo "warning: keeping orphan $rel because it changed since we installed it" >&2
    fi
  done < "$STATE_TMP"
}

# Drift warnings: a wholesale-owned file that differs from both what we last
# installed and what we are about to ship was modified locally (by the user
# or another script); it will be backed up and replaced. settings.json is
# exempt: it is merged and expected to carry machine-local edits.
drift_warnings() {
  local rel target_file src cur_hash
  for rel in "${NEW_RELS[@]}"; do
    [[ "$rel" == "settings.json" ]] && continue
    src="$(source_for_rel "$rel")"
    [[ -n "$src" && -f "$src" ]] || continue
    target_file="$TARGET/$rel"
    [[ -f "$target_file" ]] || continue
    cur_hash="$(sha256_of_file "$target_file")"
    [[ -n "$cur_hash" ]] || continue
    if [[ "$cur_hash" == "$(sha256_of_file "$src")" ]]; then
      continue
    fi
    if [[ "$HAS_STATE" -eq 1 ]]; then
      local old_hash
      old_hash="$(state_hash_of "$rel")"
      if [[ -n "$old_hash" && "$cur_hash" != "$old_hash" ]]; then
        echo "warning: $rel changed since the last install; it will be backed up and replaced" >&2
      fi
    else
      echo "note: existing $rel will be backed up and replaced" >&2
    fi
  done
}

# --- file installation -----------------------------------------------------

install_file() {
  local rel="$1"
  if [[ ! -f "$SCRIPT_DIR/$rel" ]]; then
    echo "error: missing $SCRIPT_DIR/$rel" >&2
    exit 1
  fi
  backup_if_exists "$rel"
  cp "$SCRIPT_DIR/$rel" "$TARGET/$rel"
}

install_extension() {
  local name="$1"
  if [[ ! -f "$SCRIPT_DIR/extensions/$name" ]]; then
    echo "error: missing $SCRIPT_DIR/extensions/$name" >&2
    exit 1
  fi
  backup_if_exists "$EXT_NS_DIR/$name"
  cp "$SCRIPT_DIR/extensions/$name" "$TARGET/$EXT_NS_DIR/$name"
}

install_extension_manifest() {
  local rel="$EXT_NS_DIR/package.json"
  local first=1 f
  backup_if_exists "$rel"
  {
    printf '{\n  "name": "your-minimal-pi-extensions",\n  "private": true,\n  "pi": {\n    "extensions": ['
    for f in "${EXTENSIONS[@]}"; do
      if [[ "$first" -eq 1 ]]; then
        first=0
      else
        printf ', '
      fi
      printf '"./%s"' "$f"
    done
    printf ']\n  }\n}\n'
  } > "$TARGET/$rel"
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

write_state() {
  if ! command -v python3 >/dev/null 2>&1; then
    echo "warning: python3 not found; state file not written (next install will treat this as a legacy install)" >&2
    return 0
  fi
  local version
  version="$(git -C "$SCRIPT_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  python3 - "$STATE_FILE" "$TARGET" "$version" "${NEW_RELS[@]}" <<'PY'
import datetime, hashlib, json, os, sys

state_path, target, version = sys.argv[1], sys.argv[2], sys.argv[3]
rels = sys.argv[4:]
files = {}
for rel in rels:
    path = os.path.join(target, rel)
    if os.path.isfile(path):
        with open(path, "rb") as fh:
            files[rel] = hashlib.sha256(fh.read()).hexdigest()
data = {
    "version": version,
    "installedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "files": files,
}
tmp_path = state_path + ".tmp"
with open(tmp_path, "w") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
os.replace(tmp_path, state_path)
PY
  NEW_VERSION="$version"
}

# --- main -------------------------------------------------------------------

load_state
legacy_transition
clean_orphans
drift_warnings

install_settings
for file in "${FILES[@]}"; do
  install_file "$file"
done
for file in "${EXTENSIONS[@]}"; do
  install_extension "$file"
done
install_extension_manifest

NEW_VERSION="unknown"
write_state

if [[ -n "$OLD_VERSION" ]]; then
  echo "Updated your-minimal-pi from $OLD_VERSION to $NEW_VERSION in $TARGET"
else
  echo "Installed your-minimal-pi ($NEW_VERSION) into $TARGET"
fi
echo "Previous files (if any) backed up to: $BACKUP_DIR"
echo "Ownership state recorded in: $STATE_FILE"
echo "Restart pi or run /reload to load it. Run ./uninstall.sh to revert."
