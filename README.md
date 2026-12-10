# pi_config

Personal pi (earendil-works/pi) configuration snapshot, mirrored from
`~/.pi/agent/` on the source machine. Restore on another device by copying
the files below into that device's `~/.pi/agent/` directory.

## Version

- pi: **1.9.0** (the bundled extensions use 1.9.0 APIs; a different pi
  version may need re-verification)

## Files

| File | Purpose |
|---|---|
| `settings.json` | Global settings: default model/tools, builtin extensions excluded (`mcp`, `llama.cpp`, `codemode`, `tool-search`), compaction/retry/cache-warming/notices off, skill commands off, etc. |
| `SYSTEM.md` | Minimal system prompt preamble (replaces pi's default preamble/tools/rules/docs sections). |
| `presets.json` | `plan` / `coding` presets (tools + English instructions). |
| `keybindings.json` | Disables `app.thinking.cycle` (Shift+Tab is reserved for presets). |
| `extensions/preset.ts` | **Locally modified** copy of the official preset example: Shift+Tab cycles presets, no `(none)` state, fresh sessions default to `coding`, plus plan-step extraction / `[DONE:n]` tracking borrowed from the official plan-mode example. |
| `extensions/questionnaire.ts` | Official example tool for multi-question clarifications. |
| `extensions/tps.ts` | Official pi-repo dev extension; appends a TPS/token summary line after each turn. |

## Not included (by design)

- `auth.json` — credentials; log in separately on each device.
- `models.json` — contains provider definitions and literal API keys on the
  source machine. Recreate the `duanyan` (and other) providers on the target
  device, or copy a redacted version with environment-variable references.
- `sessions/`, `install/`, `npm/`, `models-store.json`, `bin/` — runtime
  state / caches, regenerated automatically.

## Restore on a new device

1. Install pi 1.9.0 and start it once so `~/.pi/agent/` exists.
   Back up any existing `~/.pi/agent/settings.json` first.
2. Copy this repo's files into `~/.pi/agent/`, preserving the `extensions/`
   subdirectory:

   ```sh
   cp settings.json SYSTEM.md presets.json keybindings.json ~/.pi/agent/
   cp extensions/*.ts ~/.pi/agent/extensions/
   ```

3. Authenticate providers (`pi auth` or environment API keys) and recreate
   custom providers in `~/.pi/agent/models.json` if needed.
4. Restart pi (or run `/reload` in an open session).

## Verify

- Startup resource list shows the extensions; footer status shows
  `preset:coding` by default.
- `Shift+Tab` cycles `coding` <-> `plan`; in `plan`, outputting a numbered
  `Plan:` list captures steps into a widget; switching to `coding` executes
  with `[DONE:n]` tracking. `/todos` shows captured steps.
- After a turn, a `TPS x.x tok/s. out ...` line appears (from `tps.ts`).
- Questionnaire calls include both `value` and `label` per option.

## Updating this repo

After changing anything under `~/.pi/agent/` on the source machine, copy the
changed files here, review the diff (`git diff`), and commit. Never commit
`auth.json` or a `models.json` containing literal API keys.
