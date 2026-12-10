# your-minimal-pi

A minimal configuration for [pi](https://github.com/earendil-works/pi)
(1.9.0): a one-line system prompt and two switchable working identities —
`coding` for implementation (4 tools) and `plan` for read-only exploration
(5 tools).

## Why

Stock pi ships a long default system prompt (tool docs, rules, and harness
docs injected on every request) and several builtin extensions most users
never touch. For everyday coding tasks that is mostly noise and tokens. This
setup keeps the surface small:

- one-line system prompt instead of pi's default preamble/tools/rules/docs;
- builtin `mcp`, `llama.cpp`, `codemode`, and `tool-search` extensions off;
- a small managed tool surface: 4 tools in `coding` (`read`, `bash`, `edit`,
  `write`) and 5 read-only tools in `plan` (`read`, `grep`, `find`, `ls`,
  `questionnaire`) — 8 distinct managed tools in total, swapped per agent;
- retries, cache warming, telemetry, and startup notices off;
- credentials, sessions, and runtime caches are never committed.

## Usage

### Install

On a new machine (pi 1.9.0 recommended), after installing pi and starting
it once:

```sh
./install.sh    # install this configuration into ~/.pi/agent/
./uninstall.sh  # uninstall, reverting to the state before the last install
```

`install.sh` backs up any files it overwrites under
`~/.pi/agent/.your-minimal-pi-backup/<timestamp>/` before copying; if this
configuration is not for you, `uninstall.sh` puts those files back and
removes the files the install added. For `settings.json` it merges rather
than replacing wholesale: repo values win, except an existing target's
`defaultProvider`, `defaultModel`, `enabledModels`, `packages`, and
`defaultTools`, plus its custom extension entries, which are preserved — the
shipped `settings.json` therefore intentionally omits provider/model/package
selection, so each machine keeps its own. Authenticate providers yourself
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
- `/agent` — open the selector; `/agent plan` / `/agent coding` — switch directly
- `/todos` — list the captured plan steps
- `/todos hide` / `/todos show` — toggle the one-line widget
- `/todos clear` — reset plan tracking manually

### Typical flow

1. Start with `pi --agent plan` and give it the task. It explores read-only,
   asks clarifying questions via the questionnaire when needed, and ends
   with a numbered `Plan:` list.
2. A one-line widget appears (`Plan captured: N step(s) ...`).
3. Press **Shift+Tab** to switch to `coding`, then confirm execution.
   Remaining steps are injected each turn; each finished step is reported
   as `[DONE:n]` and the widget shows progress.
4. When every step is done, tracking clears itself. After each turn,
   `tps.ts` appends a `TPS x.x tok/s. out ..., in ...` line.

## Compatibility with other extensions

Switching agents only swaps the tools managed by `agents.json` (the union of
the two presets' tool lists). Tools from other extensions stay active in
both agents **if you enabled them yourself** through your own
`packages`/`defaultTools` settings — this repo neither enables nor disables
them for you, so your active tool count can exceed 4/5 with extras. The
shipped settings do turn off the builtin `mcp`, `llama.cpp`, `codemode`, and
`tool-search` extensions; if you use any of those, remove the matching
`-builtin:` lines from your installed `settings.json` after installing.

## What's in here

- `install.sh` / `uninstall.sh` — install this configuration, or uninstall
  it and revert to the state before the last install.
- `settings.json` / `SYSTEM.md` — the minimal settings and prompt.
- `agents.json` — the `plan` and `coding` definitions (tools + instructions).
- `keybindings.json` — unbinds thinking-level cycling so Shift+Tab is free.
- `extensions/agent.ts` — locally modified official preset example: agent
  switching, no `(none)` state, coding by default, and plan-step
  extraction/progress tracking borrowed from the official plan-mode example.
- `extensions/questionnaire.ts` — structured clarifying-question tool
  (plan agent only).
- `extensions/tps.ts` — per-turn token/TPS summary line.
