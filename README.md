# your-minimal-pi

A minimal configuration for [pi](https://github.com/earendil-works/pi)
(1.9.0): a one-line system prompt and three switchable working identities —
`coding` for implementation (4 tools), `plan` for read-only exploration
(5 tools), and `research` for read-only investigation (3 tools).

## Why

Stock pi ships a long default system prompt (tool docs, rules, and harness
docs injected on every request) and several builtin extensions most users
never touch. For everyday coding tasks that is mostly noise and tokens. This
setup keeps the surface small:

- one-line system prompt instead of pi's default preamble/tools/rules/docs;
- builtin `mcp`, `llama.cpp`, `codemode`, and `tool-search` extensions off;
- a small managed tool surface: 4 tools in `coding` (`read`, `bash`, `edit`,
  `write`), 5 read-only tools in `plan` (`read`, `grep`, `find`, `ls`,
  `questionnaire`), and 3 in `research` (`read`, `grep`, `questionnaire`) —
  8 distinct managed tools in total, swapped per agent;
- retries, cache warming, telemetry, and startup notices off;
- optional TinyFish-backed `websearch`/`webfetch` tools behind a single
  `/web on|off` master switch (off by default, multiple API keys with
  in-memory rotation on 401/403/429, stored only in
  `~/.pi/agent/web.json`);
- credentials, sessions, and runtime caches are never committed.

## Usage

### Install

On a new machine (pi 1.9.0 recommended), after installing pi and starting
it once:

```sh
./install.sh    # install this configuration into ~/.pi/agent/
./install.sh    # update: git pull, then re-run install.sh
./uninstall.sh  # uninstall (see below for exactly what it removes)
```

`install.sh` backs up any files it overwrites under
`~/.pi/agent/.your-minimal-pi-backup/<timestamp>/` before copying, and
records what it owns (installed version + per-file hashes) in
`~/.pi/agent/.your-minimal-pi-state.json`. Re-running it after a `git pull`
is the update path: files dropped from this config are removed from the
target only if untouched since we installed them (a locally modified file
is kept with a warning), and any wholesale-owned file
(`SYSTEM.md`/`agents.json`/`keybindings.json`) that changed since the last
install triggers a warning before being backed up and replaced.
Extensions install into the namespaced
`~/.pi/agent/extensions/your-minimal-pi/` directory (with a generated
`package.json` declaring them) so their generic filenames cannot collide
with extensions from other scripts; on the first run of the new installer,
legacy flat copies in `~/.pi/agent/extensions/` are backed up and removed
so old and new copies cannot both load. The state file needs `python3`;
without it, installs degrade to plain backup-and-copy with a warning and no
orphan/drift tracking. If this configuration is not for you,
`uninstall.sh` first snapshots the current owned files to
`~/.pi/agent/.your-minimal-pi-backup/.snapshots/<timestamp>/`, then removes
only our namespaced extension files that are still exactly as installed
(modified files and foreign files dropped into the namespace directory are
left in place with a warning), and restores the shared files
(`settings.json`, `SYSTEM.md`, `agents.json`, `keybindings.json`) wholesale
from the latest install backup — the state before the last install — after
warning about any that changed since they were installed. It does not
delete `web.json` (see below). For `settings.json` it merges rather
than replacing wholesale: repo values win, except an existing target's
`defaultProvider`, `defaultModel`, `enabledModels`, `packages`, and
`defaultTools`, plus its custom extension entries, which are preserved — the
shipped `settings.json` therefore intentionally omits provider/model/package
selection, so each machine keeps its own. The TinyFish key for `websearch`/
`webfetch` similarly lives outside the repo in `~/.pi/agent/web.json`
(`{"enabled": bool, "apiKeys": ["..."]}`, written with `0600` permissions);
`install.sh` never creates or overwrites it, and `uninstall.sh` leaves it
in place for you to delete manually. Authenticate providers yourself
(`pi auth` or environment keys) and recreate any custom providers in
`~/.pi/agent/models.json`; neither file is in this repo, by design.

### Command line

```sh
pi                      # fresh session, starts in the coding agent
pi --agent plan         # start in the plan agent
pi --agent coding       # start in the coding agent
```

In-session:

- **Shift+Tab** — toggle between `coding` and `plan`
- `/agent` — open the selector; `/agent plan` / `/agent coding` / `/agent research` — switch directly (Shift+Tab cycles all three)
- `/todos` — list the captured plan steps
- `/todos hide` / `/todos show` — toggle the one-line widget
- `/todos clear` — reset plan tracking manually
- `/web` — show web tool status (switch, masked API keys, active tools)
- `/web on` / `/web off` — master switch for both `websearch` and `webfetch`
- `/web key` — open the key management panel (TUI): list masked keys,
  add a key, delete one, or make one the active rotation start for this
  session; `/web key <value>` adds a key directly (the value lands in the
  transcript — prefer the panel/prompt);
  `/web key list` shows masked keys, `/web key remove <n>` removes one,
  `/web key clear` removes all keys and disables the web tools
- `/context` — open a `/model`-style selector (all models from configured
  providers with their context lengths; type to fuzzy-filter, ↑/↓ to move,
  Enter to pick, then type the new value)
- `/context <value>` — set the current model's `contextWindow` directly;
  `/context <provider/modelId> <value>` — set any known model. Values are
  integers with an optional `k`/`m` suffix (case-insensitive): `256000`,
  `256k`, `1m`. Persisted to `~/.pi/agent/models.json` (a `models[]` entry
  for custom providers, `modelOverrides` otherwise); no upstream-limit check

### Typical flow

1. Start with `pi --agent plan` and give it the task. It explores read-only,
   asks clarifying questions via the questionnaire when needed, and ends
   with a numbered `Plan:` list.
2. A one-line widget appears (`Plan captured: N step(s) ...`).
3. Press **Shift+Tab** to switch to `coding`, then confirm execution.
   Remaining steps are injected each turn; each finished step is reported
   as `[DONE:n]` and the widget shows progress.
4. When every step is done, tracking clears itself. After each turn,
   `display.ts` appends a `TPS x.x tok/s. out ..., in ...` line.

### CLI (non-interactive) use

`pi -p` runs a task headlessly; the coding preset is selected with
`--agent coding` (also the fresh-session default), and `websearch`/`webfetch`
take an opt-in boolean flag that applies to that run only and is never
persisted:

```sh
pi -p --agent coding "task"                # web off (CLI default in print/JSON mode)
pi -p --agent coding --web "task"          # web on for this run (requires a saved key)
pi --web=false                             # interactive session with web off this run only
pi -p --agent coding --web=false -t read,bash,edit,write "task"
                                            # strict coding tool set (a preset alone preserves
                                            # unmanaged tools from other extensions)
pi -p --agent research --web "question"    # read-only research report with web sources
```

Without the flag, interactive TUI/RPC sessions follow the persisted `/web`
switch in `web.json`; in print/JSON mode web defaults to off unless `--web`
is passed. Inside a session started with an explicit `--web`/`--web=false`,
`/web on|off` changes only that session and says so; the persisted switch is
untouched. Use `--mode json` with `-p` for machine-readable output and
`--no-session` for ephemeral runs. The `research` preset's `questionnaire`
tool is interactive-only and unavailable in print/JSON mode, so headless
research prompts should be self-contained.

## Compatibility with other extensions

Switching agents only swaps the tools managed by `agents.json` (the union of
all presets' tool lists). Tools from other extensions stay active in
every agent **if you enabled them yourself** through your own
`packages`/`defaultTools` settings — this repo neither enables nor disables
them for you, so your active tool count can exceed the preset's count with extras. The
shipped settings do turn off the builtin `mcp`, `llama.cpp`, `codemode`, and
`tool-search` extensions; if you use any of those, remove the matching
`-builtin:` lines from your installed `settings.json` after installing.

The `websearch`/`webfetch` tools work the same way: they are registered
inactive and deliberately not listed in `agents.json`, so switching agents
(Shift+Tab) preserves whatever state `/web on|off` set, instead of resetting
it to a preset list. Their master switch is the persisted `enabled` flag in
`~/.pi/agent/web.json`, and each call re-checks it — tools force-activated via
`--tools`/`defaultTools` while the switch is off return an error rather than
searching.

## What's in here

- `install.sh` / `uninstall.sh` — install or update this configuration
  (re-run `install.sh` after `git pull`), or uninstall it. Installs are
  tracked in `~/.pi/agent/.your-minimal-pi-state.json`; extensions live in
  the namespaced `extensions/your-minimal-pi/` subdirectory of the target.
- `settings.json` / `SYSTEM.md` — the minimal settings and prompt.
- `agents.json` — the `plan`, `coding`, and `research` definitions
  (tools + instructions). `research` is read-only investigation; web tools
  are intentionally not listed in any preset (see `/web` above).
- `keybindings.json` — unbinds thinking-level cycling so Shift+Tab is free.
- `extensions/agent.ts` — locally modified official preset example: agent
  switching, no `(none)` state, coding by default, and plan-step
  extraction/progress tracking borrowed from the official plan-mode example.
- `extensions/questionnaire.ts` — structured clarifying-question tool
  (plan agent only).
- `extensions/context.ts` — `/context` command to persistently set any
  model's `contextWindow` in `~/.pi/agent/models.json` (outside this repo),
  via `/model`-style selector or direct values; integer values with optional
  case-insensitive `k`/`m` suffix only.
- `extensions/display.ts` — display layer: after each turn appends a durable
  per-turn generation-TPS summary line (model streaming time only, excluding
  tool execution; per-message decode window, falling back to the request
  window — marked `(req)` — when reasoning streamed out of view or tokens
  arrive in one burst, mirroring OpenCode), and registers a catch-all compact
  collapsed renderer for every tool. Built-in
  `read`/`write`/`edit`/`bash`/`powershell`/`grep`/`find`/`ls` calls get
  dedicated one-line summaries (paths relative to cwd; `edit` backfills
  `+A −B`, shells backfill duration/lines, searches backfill counts).
  Extension, MCP, third-party, and not-yet-registered tools collapse to one
  visible line too, reusing the first line of their own renderer when present
  or a generic `name key=value ...` summary otherwise; result summaries and
  errors are stashed in render state and redrawn inline on the call line.
  `questionnaire`, `loop`, and `web` also keep their own collapsed results
  one-line (with inline summaries/errors) when installed without display.
  Expanded (`Ctrl+O`) rendering delegates to the tool's original renderers
  unchanged; on pi versions without `registerToolRenderer` the compact
  renderer is skipped.
- `extensions/web.ts` — TinyFish-backed `websearch` and `webfetch` tools
  (`GET https://api.search.tinyfish.ai`, `POST https://api.fetch.tinyfish.ai`,
  `X-API-Key` header) behind the `/web` command's master switch and the API
  key list in `~/.pi/agent/web.json` (legacy single `apiKey` migrated on
  load; rotation pointer is session-memory only). Off by default; `webfetch` output
  is capped at 30,000 characters per call. TinyFish serves a fixed 10
  results per page, so `websearch` exposes `page` (0-10) for deeper results
  and `limit` (1-10) to trim a page down.
