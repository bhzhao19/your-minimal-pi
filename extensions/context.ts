/**
 * Context Window - persistently set a model's `contextWindow` in
 * `~/.pi/agent/models.json` (the user's machine-local model config; never
 * shipped by this repo).
 *
 * Pi has no built-in TUI control for contextWindow: `/model` only selects a
 * model. This command mirrors its interaction:
 *
 * - `/context`                          open a selector like `/model`:
 *                                       type to fuzzy-filter, ↑/↓ (and
 *                                       PageUp/PageDown) to move, Enter to
 *                                       pick a model, then type the new
 *                                       value in an input dialog. Esc in the
 *                                       input dialog goes back to the
 *                                       selector (a successful change does
 *                                       too); Esc in the selector exits.
 * - `/context <value>`                  set the current model directly.
 * - `/context <provider/modelId> <v>`   set any known model directly.
 *
 * Values are integers with an optional k/m suffix (case-insensitive,
 * decimal: k = 1000, m = 1000000): `256000`, `256k`, `1M` are all valid;
 * decimals, spaces, zero and negatives are rejected without writing.
 *
 * Writes go to the provider's existing `models[]` entry when one exists
 * (custom providers), otherwise to `modelOverrides.<id>` (built-in and
 * extension-provided models). The file is replaced atomically with its
 * previous permissions preserved. After writing, the model registry is
 * refreshed from disk; if the changed model is the current one, the session
 * is reseated onto the refreshed instance so the new value applies at once.
 * Nothing is adjusted in-session only - the file is the sole source of truth.
 * Whether the upstream provider accepts the configured size is the user's
 * responsibility; no cap is enforced here.
 */

import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, fuzzyFilter, getSelectPageIndex, Input, SelectList, Spacer, Text, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";

const MAX_VISIBLE = 10;

type RegistryModel = ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>[number];
type PlainObject = Record<string, unknown>;

function modelsPath(): string {
	return join(getAgentDir(), "models.json");
}

function isPlainObject(value: unknown): value is PlainObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse `256000` / `256k` / `1M` into tokens; null when invalid. */
function parseValue(raw: string): number | null {
	const match = /^([0-9]+)([kKmM])?$/.exec(raw.trim());
	if (!match) return null;
	const base = Number(match[1]);
	const suffix = match[2]?.toLowerCase();
	const multiplier = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
	const value = base * multiplier;
	if (!Number.isSafeInteger(value) || value <= 0) return null;
	return value;
}

/** Human form for list display: 1000000 -> "1m", 256000 -> "256k", else raw. */
function formatValue(value: number): string {
	if (value % 1_000_000 === 0) return `${value / 1_000_000}m`;
	if (value % 1_000 === 0) return `${value / 1_000}k`;
	return String(value);
}

function modelKey(provider: string, id: string): string {
	return `${provider}\0${id}`;
}

interface ModelsFile {
	data: PlainObject;
	parseError: string | null;
}

function loadModelsFile(): ModelsFile {
	const path = modelsPath();
	if (!existsSync(path)) return { data: {}, parseError: null };
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
		if (!isPlainObject(parsed)) return { data: {}, parseError: "top level is not a JSON object" };
		return { data: parsed, parseError: null };
	} catch (err) {
		return { data: {}, parseError: String(err) };
	}
}

/**
 * Persist `contextWindow` for one model. Returns an error string, or null on
 * success. Rewrites the file atomically, preserving its previous mode (it may
 * contain literal API keys; fall back to 0600 for a new file).
 */
function writeContextWindow(provider: string, id: string, value: number): string | null {
	const path = modelsPath();
	const { data, parseError } = loadModelsFile();
	if (parseError) return `could not parse ${path} (${parseError}); refusing to overwrite it`;

	if (!isPlainObject(data.providers)) data.providers = {};
	const providers = data.providers as PlainObject;
	if (!isPlainObject(providers[provider])) providers[provider] = {};
	const providerObj = providers[provider] as PlainObject;

	const customEntry = Array.isArray(providerObj.models)
		? providerObj.models.find((e) => isPlainObject(e) && e.id === id)
		: undefined;
	if (customEntry !== undefined) {
		if (!isPlainObject(customEntry)) return `${provider}/${id} in ${path} is not an object; refusing to change it`;
		customEntry.contextWindow = value;
	} else {
		if (!isPlainObject(providerObj.modelOverrides)) providerObj.modelOverrides = {};
		const overrides = providerObj.modelOverrides as PlainObject;
		if (!isPlainObject(overrides[id])) overrides[id] = {};
		(overrides[id] as PlainObject).contextWindow = value;
	}

	let mode = 0o600;
	try {
		mode = statSync(path).mode & 0o777;
	} catch {
		// New file: writeFileSync's mode below applies.
	}
	const tmpPath = `${path}.tmp-${process.pid}`;
	try {
		writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
		renameSync(tmpPath, path);
	} catch (err) {
		return `failed to write ${path}: ${String(err)}`;
	}
	try {
		chmodSync(path, mode);
	} catch {
		// Best effort; the tmp file already carried the mode.
	}
	return null;
}

/** Selector state carried across the select -> input -> select round-trips. */
interface SelectorState {
	query: string;
	selectedKey: string | null;
}

function createContextSelector(
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	done: (model: RegistryModel | null) => void,
	models: RegistryModel[],
	current: RegistryModel | undefined,
	state: SelectorState,
	hint: string,
) {
	const container = new Container();
	const listContainer = new Container();
	const detail = new Text("", 0, 0);
	const searchInput = new Input();
	if (state.query) searchInput.setValue(state.query);
	const currentKey = current ? modelKey(current.provider, current.id) : null;
	let filtered = state.query ? fuzzyFilter(models, state.query, (m) => `${m.provider}/${m.id} ${m.name ?? ""}`) : models;

	const describe = (m: RegistryModel | undefined) =>
		m ? `  Model: ${m.provider}/${m.id} · contextWindow: ${formatValue(m.contextWindow)} (${m.contextWindow})` : "  No matching models";

	let selectList: SelectList;
	let selectedIndex = 0;

	function syncSelection(itemValue: string): void {
		const index = filtered.findIndex((m) => modelKey(m.provider, m.id) === itemValue);
		if (index >= 0) {
			selectedIndex = index;
			state.selectedKey = itemValue;
		}
		detail.setText(theme.fg("muted", describe(filtered[selectedIndex])));
	}

	function rebuildList(): void {
		selectList = new SelectList(
			filtered.map((m) => {
				const isCurrent = modelKey(m.provider, m.id) === currentKey;
				return {
					value: modelKey(m.provider, m.id),
					label: `${isCurrent ? "✓ " : ""}${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ""}`,
					description: `${formatValue(m.contextWindow)} [${m.provider}]${isCurrent ? " · current" : ""}`,
				};
			}),
			MAX_VISIBLE,
			{
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("warning", text),
			},
			{ minPrimaryColumnWidth: 40 },
		);
		selectList.onSelect = (item) => {
			const model = filtered.find((m) => modelKey(m.provider, m.id) === item.value);
			if (model) done(model);
		};
		selectList.onCancel = () => done(null);
		selectList.onSelectionChange = (item) => syncSelection(item.value);
		selectList.setSelectedIndex(Math.min(selectedIndex, Math.max(0, filtered.length - 1)));
		listContainer.clear();
		listContainer.addChild(selectList);
		const selected = selectList.getSelectedItem();
		if (selected) syncSelection(selected.value);
		else detail.setText(theme.fg("muted", describe(undefined)));
	}

	// Initial selection: previously selected model, else the current one, else first.
	{
		const byKey = (key: string | null) => (key ? filtered.findIndex((m) => modelKey(m.provider, m.id) === key) : -1);
		let index = byKey(state.selectedKey);
		if (index < 0) index = byKey(currentKey);
		selectedIndex = index >= 0 ? index : 0;
	}
	rebuildList();

	function filterModels(query: string): void {
		state.query = query;
		const preferred = filtered[selectedIndex];
		filtered = query ? fuzzyFilter(models, query, (m) => `${m.provider}/${m.id} ${m.name ?? ""}`) : models;
		const preferredIndex = preferred
			? filtered.findIndex((m) => modelKey(m.provider, m.id) === modelKey(preferred.provider, preferred.id))
			: -1;
		selectedIndex = preferredIndex >= 0 ? preferredIndex : query ? 0 : Math.min(selectedIndex, Math.max(0, filtered.length - 1));
		rebuildList();
	}

	searchInput.onSubmit = () => {
		const model = filtered[selectedIndex];
		if (model) done(model);
	};

	container.addChild(new Text(theme.fg("accent", "Set context window"), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("muted", hint), 0, 0));
	container.addChild(new Spacer(1));
	container.addChild(searchInput);
	container.addChild(new Spacer(1));
	container.addChild(listContainer);
	container.addChild(new Spacer(1));
	container.addChild(detail);
	container.addChild(new Spacer(1));
	container.addChild(new Text(theme.fg("dim", "  ↑↓ navigate · enter change · esc cancel"), 0, 0));

	return {
		capturesViewportInput: true,
		get focused() {
			return searchInput.focused;
		},
		set focused(value: boolean) {
			searchInput.focused = value;
		},
		render(width: number) {
			return container.render(width);
		},
		invalidate() {
			container.invalidate();
		},
		handleInput(data: string) {
			const pageIndex = getSelectPageIndex(keybindings, data, selectedIndex, filtered.length, MAX_VISIBLE);
			const isSelectKey =
				keybindings.matches(data, "tui.select.up") ||
				keybindings.matches(data, "tui.select.down") ||
				pageIndex !== undefined ||
				keybindings.matches(data, "tui.select.confirm") ||
				keybindings.matches(data, "tui.select.cancel");
			if (isSelectKey) {
				selectList.handleInput(data);
			} else {
				const previousQuery = searchInput.getValue();
				searchInput.handleInput(data);
				const query = searchInput.getValue();
				if (query !== previousQuery) filterModels(query);
			}
			tui.requestRender();
		},
	};
}

const USAGE = "Usage: /context | /context <value> | /context <provider/modelId> <value>";

export default function contextExtension(pi: ExtensionAPI) {
	async function applyAndNotify(ctx: ExtensionContext, provider: string, id: string, value: number): Promise<void> {
		const error = writeContextWindow(provider, id, value);
		if (error) {
			ctx.ui.notify(`Error: ${error}. No change made.`, "error");
			return;
		}
		let reloadNote = "";
		try {
			const result = await ctx.modelRegistry.refresh();
			const registryError = ctx.modelRegistry.getError();
			if (registryError) reloadNote = ` Warning: registry reload reported: ${registryError}`;
			else if (result.errors.size > 0) reloadNote = ` Warning: registry reload reported errors for: ${[...result.errors.keys()].join(", ")}`;
		} catch (err) {
			reloadNote = ` Warning: registry reload failed: ${String(err)}`;
		}
		const current = ctx.model;
		if (current && current.provider === provider && current.id === id) {
			const refreshed = ctx.modelRegistry.find(provider, id);
			if (refreshed) {
				const switched = await pi.setModel(refreshed);
				if (!switched) reloadNote += " Could not switch the current session to the reloaded model; reopen /model or restart pi.";
			}
		}
		ctx.ui.notify(`Context window persisted for ${provider}/${id}: ${formatValue(value)} (${value}) in ${modelsPath()}.${reloadNote}`, "info");
	}

	async function openSelector(ctx: ExtensionContext): Promise<void> {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			ctx.ui.notify(`The model selector needs the TUI. Use the direct form instead.\n${USAGE}`, "error");
			return;
		}
		try {
			await ctx.modelRegistry.refresh();
		} catch {
			// Fall through with the current snapshot; `getAvailable()` below
			// still reflects the last successfully loaded registry.
		}
		// Two-level navigation: Esc in the selector exits to the editor;
		// Esc/empty/invalid in the input dialog, and a successful change,
		// all return to the selector with its query/selection preserved.
		const state: SelectorState = { query: "", selectedKey: null };
		for (;;) {
			// Show only the session's scoped models (`--models`/`enabledModels`,
			// same set as /scoped-models and Ctrl+P cycling) when scoping is
			// configured. Scoped entries are a session-start snapshot, so map
			// them onto the freshly refreshed instances by provider/id -
			// otherwise returning here after an edit would show stale values.
			// With no scoping configured (empty scopedModels), fall back to
			// every available model.
			const available = ctx.modelRegistry.getAvailable();
			const scoped = ctx.scopedModels.length > 0;
			let models: RegistryModel[];
			if (scoped) {
				const availableByKey = new Map(available.map((m) => [modelKey(m.provider, m.id), m]));
				models = [];
				const seen = new Set<string>();
				for (const entry of ctx.scopedModels) {
					const key = modelKey(entry.model.provider, entry.model.id);
					const refreshed = availableByKey.get(key);
					if (refreshed && !seen.has(key)) {
						seen.add(key);
						models.push(refreshed);
					}
				}
				if (models.length === 0) {
					ctx.ui.notify("The scoped models (see /scoped-models) are currently unavailable. Check provider login with /login.", "warning");
					return;
				}
			} else {
				models = available;
				if (models.length === 0) {
					ctx.ui.notify("No models from configured providers. Use /login to add providers.", "warning");
					return;
				}
			}
			const current = ctx.model;
			// Scoped mode keeps the configured (`enabledModels`) order exactly
			// as-is - the user-curated cycle order is worth more than putting
			// the current model first; the selector still lands its cursor on
			// the current/last-selected row. Unscoped lists keep the
			// current-first, then provider/id ordering.
			let sorted: RegistryModel[];
			if (scoped) {
				sorted = models;
			} else {
				const currentKey = current ? modelKey(current.provider, current.id) : null;
				sorted = [...models].sort((a, b) => {
					const aCurrent = currentKey !== null && modelKey(a.provider, a.id) === currentKey;
					const bCurrent = currentKey !== null && modelKey(b.provider, b.id) === currentKey;
					if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
					const byProvider = a.provider.localeCompare(b.provider);
					return byProvider !== 0 ? byProvider : a.id.localeCompare(b.id);
				});
			}
			const hint = scoped
				? "Showing scoped models only (see /scoped-models). Use /login to add providers."
				: "Only showing models from configured providers. Use /login to add providers.";
			const selected = await ctx.ui.custom<RegistryModel | null>((tui, theme, keybindings, done) =>
				createContextSelector(tui, theme, keybindings, done, sorted, current, state, hint),
			);
			if (!selected) return;

			const entered = await ctx.ui.input(
				`contextWindow for ${selected.provider}/${selected.id} (current: ${formatValue(selected.contextWindow)}) — esc to go back`,
				"e.g. 256k, 1m, 256000",
			);
			if (entered === undefined || entered.trim() === "") continue;
			const value = parseValue(entered.trim());
			if (value === null) {
				ctx.ui.notify(`Invalid value "${entered.trim()}". Use an integer with optional k/m suffix (e.g. 256000, 256k, 1m). No change made.`, "error");
				continue;
			}
			await applyAndNotify(ctx, selected.provider, selected.id, value);
		}
	}

	pi.registerCommand("context", {
		description: "Set a model's contextWindow in ~/.pi/agent/models.json: /context, /context <value>, /context <provider/modelId> <value>",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length === 0) {
				await openSelector(ctx);
				return;
			}
			if (parts.length === 1) {
				const value = parseValue(parts[0]);
				if (value === null) {
					ctx.ui.notify(`Invalid value "${parts[0]}". Use an integer with optional k/m suffix (e.g. 256000, 256k, 1m).\n${USAGE}`, "error");
					return;
				}
				const current = ctx.model;
				if (!current) {
					ctx.ui.notify(`No current model is selected; nothing to change.\n${USAGE}`, "error");
					return;
				}
				await applyAndNotify(ctx, current.provider, current.id, value);
				return;
			}
			if (parts.length === 2) {
				const slash = parts[0].indexOf("/");
				if (slash <= 0 || slash === parts[0].length - 1) {
					ctx.ui.notify(`Expected a global <provider/modelId> as the first argument.\n${USAGE}`, "error");
					return;
				}
				const provider = parts[0].slice(0, slash);
				const id = parts[0].slice(slash + 1);
				const value = parseValue(parts[1]);
				if (value === null) {
					ctx.ui.notify(`Invalid value "${parts[1]}". Use an integer with optional k/m suffix (e.g. 256000, 256k, 1m).\n${USAGE}`, "error");
					return;
				}
				if (!ctx.modelRegistry.find(provider, id)) {
					ctx.ui.notify(`Unknown model ${provider}/${id}. Run /context to pick from models with configured providers, or /model to see them.\n${USAGE}`, "error");
					return;
				}
				await applyAndNotify(ctx, provider, id, value);
				return;
			}
			ctx.ui.notify(`Too many arguments.\n${USAGE}`, "error");
		},
	});
}
