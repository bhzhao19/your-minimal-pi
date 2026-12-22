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
import { Container, fuzzyFilter, getSelectPageIndex, Input, Spacer, Text, type KeybindingsManager } from "@earendil-works/pi-tui";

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

class ContextSelector extends Container {
	readonly capturesViewportInput = true;
	private searchInput = new Input();
	private listContainer = new Container();
	private all: RegistryModel[];
	private filtered: RegistryModel[];
	private selectedIndex = 0;
	private currentKey: string | null;
	private theme: Theme;
	private keybindings: KeybindingsManager;
	private done: (model: RegistryModel | null) => void;
	private state: SelectorState;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		theme: Theme,
		keybindings: KeybindingsManager,
		done: (model: RegistryModel | null) => void,
		models: RegistryModel[],
		current: RegistryModel | undefined,
		state: SelectorState,
		hint: string,
	) {
		super();
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.all = models;
		this.filtered = models;
		this.currentKey = current ? modelKey(current.provider, current.id) : null;
		this.state = state;

		this.addChild(new Text(theme.fg("accent", "Set context window"), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("muted", hint), 0, 0));
		this.addChild(new Spacer(1));
		this.searchInput.onSubmit = () => this.confirmSelected();
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));
		this.addChild(this.listContainer);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  ↑↓ navigate · enter change · esc cancel"), 0, 0));

		if (state.query) this.searchInput.setValue(state.query);
		this.filtered = state.query
			? fuzzyFilter(models, state.query, (m) => `${m.provider}/${m.id} ${m.name ?? ""}`)
			: models;
		const byKey = (key: string | null) =>
			key ? this.filtered.findIndex((m) => modelKey(m.provider, m.id) === key) : -1;
		let index = byKey(state.selectedKey);
		if (index < 0) index = byKey(this.currentKey);
		this.selectedIndex = index >= 0 ? index : 0;
		this.updateList();
	}

	private selectedModel(): RegistryModel | undefined {
		return this.filtered[this.selectedIndex];
	}

	private confirmSelected(): void {
		const model = this.selectedModel();
		if (model) this.done(model);
	}

	private filterModels(query: string): void {
		this.state.query = query;
		const preferred = this.selectedModel();
		this.filtered = query
			? fuzzyFilter(this.all, query, (m) => `${m.provider}/${m.id} ${m.name ?? ""}`)
			: this.all;
		const preferredIndex = preferred
			? this.filtered.findIndex((m) => modelKey(m.provider, m.id) === modelKey(preferred.provider, preferred.id))
			: -1;
		this.selectedIndex = preferredIndex >= 0 ? preferredIndex : query ? 0 : Math.min(this.selectedIndex, Math.max(0, this.filtered.length - 1));
		this.updateList();
	}

	private updateList(): void {
		const theme = this.theme;
		this.listContainer.clear();
		const startIndex = Math.max(0, Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.filtered.length - MAX_VISIBLE));
		const endIndex = Math.min(startIndex + MAX_VISIBLE, this.filtered.length);
		for (let i = startIndex; i < endIndex; i++) {
			const item = this.filtered[i];
			if (!item) continue;
			const isSelected = i === this.selectedIndex;
			const isCurrent = this.currentKey === modelKey(item.provider, item.id);
			const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
			const currentMarker = isCurrent ? theme.fg("accent", "✓ ") : "  ";
			const modelText = isSelected ? theme.fg("accent", item.id) : item.id;
			const nameText = item.name && item.name !== item.id ? theme.fg("muted", ` (${item.name})`) : "";
			const providerBadge = theme.fg("muted", `[${item.provider}]`);
			const contextText = theme.fg("muted", ` · ${formatValue(item.contextWindow)}`);
			this.listContainer.addChild(new Text(`${cursor}${currentMarker}${modelText}${nameText} ${providerBadge}${contextText}`, 0, 0));
		}
		if (startIndex > 0 || endIndex < this.filtered.length) {
			this.listContainer.addChild(new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filtered.length})`), 0, 0));
		}
		if (this.filtered.length === 0) {
			this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
		} else {
			const selected = this.selectedModel();
			if (selected) {
				this.listContainer.addChild(new Spacer(1));
				this.listContainer.addChild(
					new Text(theme.fg("muted", `  Model: ${selected.provider}/${selected.id} · contextWindow: ${formatValue(selected.contextWindow)} (${selected.contextWindow})`), 0, 0),
				);
			}
		}
		const current = this.selectedModel();
		if (current) this.state.selectedKey = modelKey(current.provider, current.id);
	}

	handleInput(data: string): void {
		const kb = this.keybindings;
		const pageIndex = getSelectPageIndex(kb, data, this.selectedIndex, this.filtered.length, MAX_VISIBLE);
		if (kb.matches(data, "tui.select.up")) {
			if (this.filtered.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filtered.length - 1 : this.selectedIndex - 1;
			this.updateList();
		} else if (kb.matches(data, "tui.select.down")) {
			if (this.filtered.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filtered.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList();
		} else if (pageIndex !== undefined) {
			if (this.filtered.length === 0 || pageIndex === this.selectedIndex) return;
			this.selectedIndex = pageIndex;
			this.updateList();
		} else if (kb.matches(data, "tui.select.confirm")) {
			this.confirmSelected();
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.done(null);
		} else {
			const previousQuery = this.searchInput.getValue();
			this.searchInput.handleInput(data);
			const query = this.searchInput.getValue();
			if (query !== previousQuery) this.filterModels(query);
		}
	}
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
			const selected = await ctx.ui.custom<RegistryModel | null>((_tui, theme, keybindings, done) =>
				new ContextSelector(theme, keybindings, done, sorted, current, state, hint),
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
