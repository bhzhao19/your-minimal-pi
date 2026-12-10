# your-minimal-pi

A minimal configuration for [pi](https://github.com/earendil-works/pi)
(1.9.0): a one-line system prompt, only the tools you actually need, and two
switchable working identities — `coding` for implementation and `plan` for
read-only exploration.

## Why

Stock pi ships a long default system prompt (tool docs, rules, and harness
docs injected on every request) and several builtin extensions most users
never touch. For everyday coding tasks that is mostly noise and tokens. This
setup keeps the surface small:

- one-line system prompt instead of pi's default preamble/tools/rules/docs;
- builtin `mcp`, `llama.cpp`, `codemode`, and `tool-search` extensions off;
- four default tools (`read`, `bash`, `edit`, `write`);
- retries, cache warming, telemetry, and startup notices off;
- credentials, sessions, and runtime caches are never committed.

## Usage

Restore on a new machine (pi 1.9.0 recommended):

```sh
# after installing pi and starting it once so ~/.pi/agent/ exists
cp settings.json SYSTEM.md agents.json keybindings.json ~/.pi/agent/
cp extensions/*.ts ~/.pi/agent/extensions/
```

Then authenticate providers yourself (`pi auth` or environment keys) and
recreate any custom providers in `~/.pi/agent/models.json` — neither file is
in this repo, by design.

Once running:

- A fresh session starts in the `coding` agent (shown in the footer status).
- **Shift+Tab** toggles between `coding` and `plan`. You can also use
  `/agent`, `/agent plan`, or start with `pi --agent plan`.
- In `plan`, the agent only explores (read/grep/find/ls/questionnaire), asks
  clarifying questions when needed, and ends with a numbered `Plan:` list.
  The steps appear as a one-line summary widget; `/todos` lists them,
  `/todos hide|show` toggles the widget, `/todos clear` resets tracking.
- Switch back to `coding` to execute the plan: remaining steps are injected
  each turn, progress is reported as `[DONE:n]`, and tracking clears itself
  when every step is done.
- After each turn, `tps.ts` appends a `TPS x.x tok/s. out ..., in ...` line.

## What's in here

- `settings.json` / `SYSTEM.md` — the minimal settings and prompt.
- `agents.json` — the `plan` and `coding` definitions (tools + instructions).
- `keybindings.json` — unbinds thinking-level cycling so Shift+Tab is free.
- `extensions/agent.ts` — locally modified official preset example: agent
  switching, no `(none)` state, coding by default, and plan-step
  extraction/progress tracking borrowed from the official plan-mode example.
- `extensions/questionnaire.ts` — structured clarifying-question tool
  (plan agent only).
- `extensions/tps.ts` — per-turn token/TPS summary line.
