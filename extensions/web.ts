/**
 * Web Tools - TinyFish-backed websearch/webfetch, behind one master switch.
 *
 * Both tools share a single switch and a list of TinyFish API keys, stored
 * in `~/.pi/agent/web.json` (`{ "enabled": boolean, "apiKeys": string[] }`;
 * a legacy `{ "apiKey": string }` file is migrated in memory on load). The
 * file is machine-local secret state: install.sh never creates or overwrites
 * it, and .gitignore keeps it out of the repo.
 *
 * Key rotation is deliberately memory-only: a closure pointer starts at 0
 * on each session load and advances past a key only when it fails with
 * 401/403/429 (the next key is then tried within the same call). Nothing
 * about which key is "current" is persisted, so there is no bad-key state
 * to maintain and no write races; a dead key costs one failed attempt at
 * the start of each new session before rotation moves past it.
 *
 * Usage (pi command):
 * - `/web`            - show status (switch, masked keys, active tools)
 * - `/web on|off`     - master switch for both tools, persisted immediately
 * - `/web key`        - open the key management panel (TUI; add prompt
 *                       elsewhere): select a key to delete it or make it the
 *                       active rotation start for this session
 * - `/web key <value>`- add the key directly (value lands in the transcript)
 * - `/web key add <value>` / `/web key list` / `/web key remove <n>`
 * - `/web key clear`  - remove all keys and disable the web tools
 *
 * CLI: `--web` / `--web=false` forces the switch for one run only (never
 * persisted, still requires a saved key to enable). Without the flag,
 * print/JSON mode defaults to off; TUI/RPC follow the persisted switch above.
 *
 * Tools are registered with `defaultActive: false` and are deliberately NOT
 * listed in agents.json, so agent.ts preset switching preserves the /web
 * state instead of resetting it. As a second line of defense, `execute()`
 * re-reads the config on every call and refuses to run while disabled.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Container, getSelectPageIndex, Spacer, Text, type KeybindingsManager } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const TOOL_NAMES = ["websearch", "webfetch"] as const;
const SEARCH_URL = "https://api.search.tinyfish.ai";
const FETCH_URL = "https://api.fetch.tinyfish.ai";
const SEARCH_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 150_000;
const MAX_FETCH_CHARS = 30_000;

interface WebConfig {
	enabled: boolean;
	apiKeys: string[];
}

const DEFAULT_CONFIG: WebConfig = { enabled: false, apiKeys: [] };

function hasKeys(cfg: WebConfig): boolean {
	return cfg.apiKeys.length > 0;
}

interface WebSearchResultItem {
	position?: number;
	site_name?: string;
	title?: string;
	snippet?: string;
	url?: string;
	date?: string;
	publisher?: string;
}

interface WebSearchDetails {
	query: string;
	totalResults: number;
	page: number;
	results: WebSearchResultItem[];
}

interface WebFetchResultItem {
	url?: string;
	final_url?: string;
	title?: string | null;
	description?: string | null;
	text?: string | null;
}

interface WebFetchErrorItem {
	url?: string;
	error?: string;
	status?: number;
}

interface WebFetchDetails {
	requestedUrl: string;
	finalUrl?: string;
	title?: string | null;
	truncated: boolean;
	totalChars: number;
	errors: WebFetchErrorItem[];
}

interface WebErrorDetails {
	error: string;
}

function configPath(): string {
	return join(getAgentDir(), "web.json");
}

function loadConfig(): { cfg: WebConfig; parseError: string | null } {
	const path = configPath();
	if (!existsSync(path)) return { cfg: { ...DEFAULT_CONFIG }, parseError: null };
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<WebConfig> & { apiKey?: unknown };
		const declared = Array.isArray(raw.apiKeys)
			? raw.apiKeys
			: typeof raw.apiKey === "string"
				? [raw.apiKey]
				: [];
		const apiKeys = [...new Set(declared.map((k) => (typeof k === "string" ? k.trim() : "")).filter(Boolean))];
		return {
			cfg: {
				enabled: raw.enabled === true,
				apiKeys,
			},
			parseError: null,
		};
	} catch (err) {
		return { cfg: { ...DEFAULT_CONFIG }, parseError: String(err) };
	}
}

function saveConfig(cfg: WebConfig): void {
	const path = configPath();
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
	try {
		chmodSync(path, 0o600);
	} catch {
		// Best effort: writeFile mode already applied 0600 on creation.
	}
}

function maskedKey(apiKey: string): string {
	if (!apiKey) return "not set";
	if (apiKey.length <= 4) return "****";
	return `****${apiKey.slice(-4)}`;
}

function errorResult(message: string) {
	const details: WebErrorDetails = { error: message };
	return {
		content: [{ type: "text" as const, text: message }],
		details,
	};
}

function httpErrorHint(status: number): string {
	if (status === 401 || status === 403) return " Check the API key with /web key.";
	if (status === 429) return " Rate limited by TinyFish; wait and retry later.";
	return "";
}

async function fetchWithTimeout(
	url: string,
	init: RequestInit,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<Response> {
	const controller = new AbortController();
	let timedOut = false;
	const onAbort = () => controller.abort(signal?.reason);
	if (signal) {
		if (signal.aborted) controller.abort(signal.reason);
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	try {
		return await fetch(url, { ...init, signal: controller.signal });
	} catch (err) {
		if (timedOut) throw new Error(`request timed out after ${timeoutMs}ms`);
		if (signal?.aborted) throw new Error("request cancelled");
		throw err;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

export default function webExtension(pi: ExtensionAPI) {
	// Per-session CLI override from `--web` / `--web=false` (never persisted).
	// Set from the flag at session_start; an explicit flag also makes
	// /web on|off session-only. Without a flag, print/JSON (CLI) runs default
	// to off while TUI/RPC follow the persisted /web switch in web.json.
	let webFlagExplicit = false;
	let webFlagOverride: boolean | undefined;

	// In-memory rotation pointer: starts at 0 on every session load, sticks
	// to the last key that worked, and is advanced past keys that fail with
	// 401/403/429. Deliberately never persisted (see header comment).
	let currentKeyIndex = 0;

	pi.registerFlag("web", {
		description:
			"Enable websearch/webfetch for this run only: --web (on) or --web=false (off). Omit to use the /web switch; in print/JSON mode web defaults to off",
		type: "boolean",
	});

	function parseWebFlag(value: unknown): boolean | undefined {
		if (value === true || value === "true") return true;
		if (value === false || value === "false") return false;
		return undefined;
	}

	function isEnabled(cfg: WebConfig): boolean {
		if (webFlagOverride !== undefined) return webFlagOverride && hasKeys(cfg);
		return cfg.enabled && hasKeys(cfg);
	}

	function applyState(cfg: WebConfig, ctx?: ExtensionContext): void {
		const active = pi.getActiveTools();
		if (isEnabled(cfg)) {
			pi.setActiveTools([...new Set([...active, ...TOOL_NAMES])]);
		} else {
			pi.setActiveTools(active.filter((t) => !(TOOL_NAMES as readonly string[]).includes(t)));
		}
		if (ctx) updateStatus(cfg, ctx);
	}

	function updateStatus(cfg: WebConfig, ctx: ExtensionContext): void {
		if (isEnabled(cfg)) {
			ctx.ui.setStatus("web", ctx.ui.theme.fg("accent", "web:on"));
		} else {
			ctx.ui.setStatus("web", undefined);
		}
	}

	function guard(cfg: WebConfig): string | null {
		if (webFlagOverride === false) {
			return "Error: web tools are off for this session (CLI --web=false or the CLI default). Pass --web to enable them for this run.";
		}
		if (webFlagOverride === undefined && !cfg.enabled) {
			return "Error: web tools are disabled by the /web master switch. Run /web on to enable websearch and webfetch.";
		}
		if (!hasKeys(cfg)) {
			return "Error: no TinyFish API keys configured. Run /web key to add one.";
		}
		return null;
	}

	type RotationResult =
		| { ok: true; bodyText: string; keyIndex: number }
		| { ok: false; kind: "http"; status: number; bodyText: string; keyIndex: number; exhausted: boolean }
		| { ok: false; kind: "network"; message: string };

	/**
	 * Run `buildRequest(key)` against the configured keys in rotation order,
	 * starting at the in-memory pointer. 401/403/429 advance to the next key
	 * within the same call (at most one full cycle); the pointer then sticks
	 * to the key that worked. Other HTTP errors and network failures return
	 * immediately - rotating cannot help those. If every key fails, the
	 * pointer is restored to where this call started.
	 */
	async function requestWithRotation(
		cfg: WebConfig,
		buildRequest: (apiKey: string) => Promise<Response>,
	): Promise<RotationResult> {
		const keys = cfg.apiKeys;
		const start = ((currentKeyIndex % keys.length) + keys.length) % keys.length;
		let lastStatus = 0;
		let lastBody = "";
		let lastIndex = start;
		for (let attempt = 0; attempt < keys.length; attempt++) {
			const index = (start + attempt) % keys.length;
			let response: Response;
			try {
				response = await buildRequest(keys[index]);
			} catch (err) {
				return { ok: false, kind: "network", message: err instanceof Error ? err.message : String(err) };
			}
			const bodyText = await response.text();
			if (response.ok) {
				currentKeyIndex = index;
				return { ok: true, bodyText, keyIndex: index };
			}
			lastStatus = response.status;
			lastBody = bodyText;
			lastIndex = index;
			if (response.status !== 401 && response.status !== 403 && response.status !== 429) {
				return { ok: false, kind: "http", status: response.status, bodyText, keyIndex: index, exhausted: false };
			}
		}
		currentKeyIndex = start;
		return { ok: false, kind: "http", status: lastStatus, bodyText: lastBody, keyIndex: lastIndex, exhausted: true };
	}

	function rotationErrorResult(prefix: string, cfg: WebConfig, result: RotationResult): ReturnType<typeof errorResult> {
		if (!result.ok && result.kind === "network") {
			return errorResult(`Error: ${prefix} request failed: ${result.message}`);
		}
		if (!result.ok) {
			const usedKey = cfg.apiKeys[result.keyIndex] ?? "";
			const snippet = result.bodyText.slice(0, 500).replaceAll(usedKey, "****");
			const exhaustedNote = result.exhausted
				? ` All ${cfg.apiKeys.length} configured API key(s) failed; last failure shown.`
				: "";
			return errorResult(
				`Error: TinyFish ${prefix} failed (HTTP ${result.status}): ${snippet || "unknown error"}.${httpErrorHint(result.status)}${exhaustedNote}`,
			);
		}
		return errorResult(`Error: ${prefix} failed unexpectedly.`);
	}

	// --- websearch -------------------------------------------------------

	const WebSearchParams = Type.Object({
		query: Type.String({ description: "Search query (1-2000 characters)" }),
		purpose: Type.Optional(
			Type.String({
				description:
					"Optional short statement of the underlying goal; helps TinyFish rank results against intent",
			}),
		),
		// TinyFish serves a fixed 10 results per page with no count parameter;
		// page (0-10) selects the slice of the ranking, limit trims it locally.
		page: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: 10,
				description: "Result page starting at 0; each page has up to 10 results (default 0). Use page 1+ only if the first page is not enough.",
			}),
		),
		limit: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 10,
				description: "Max results to return from this page, 1-10 (default 10). Use a smaller limit for a quick overview.",
			}),
		),
	});

	pi.registerTool({
		name: "websearch",
		label: "Web Search",
		description:
			"Search the web via TinyFish and get ranked results with title, URL, and snippet. Use for current or external information you do not already have.",
		promptSnippet: "Search the web (TinyFish)",
		promptGuidelines: [
			"Use websearch for current/external facts, then webfetch a promising result URL for full content rather than relying only on snippets.",
			"One search usually suffices; stop once answered — don't chase incidental context.",
		],
		parameters: WebSearchParams,
		defaultActive: false,
		annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },

		async execute(_toolCallId, params, signal) {
			const { cfg } = loadConfig();
			const blocked = guard(cfg);
			if (blocked) return errorResult(blocked);

			const query = params.query.trim();
			if (!query) return errorResult("Error: query must not be empty.");

			const page = params.page ?? 0;
			const searchParams = new URLSearchParams({ query, page: String(page) });
			if (params.purpose?.trim()) searchParams.set("purpose", params.purpose.trim());

			const rotated = await requestWithRotation(cfg, (apiKey) =>
				fetchWithTimeout(
					`${SEARCH_URL}?${searchParams.toString()}`,
					{ method: "GET", headers: { "X-API-Key": apiKey } },
					signal,
					SEARCH_TIMEOUT_MS,
				),
			);
			if (!rotated.ok) return rotationErrorResult("search", cfg, rotated);
			const bodyText = rotated.bodyText;

			let data: { query?: string; total_results?: number; page?: number; results?: WebSearchResultItem[] };
			try {
				data = JSON.parse(bodyText);
			} catch {
				return errorResult("Error: TinyFish search returned a non-JSON response.");
			}

			const allResults = data.results ?? [];
			const limit = params.limit ?? 10;
			const results = allResults.slice(0, limit);
			const details: WebSearchDetails = {
				query: data.query ?? query,
				// API's total_results counts only this page's results, not all matches.
				totalResults: data.total_results ?? allResults.length,
				page: data.page ?? page,
				results,
			};

			if (results.length === 0) {
				return {
					content: [{ type: "text" as const, text: `No results for "${query}".` }],
					details,
				};
			}

			const lines = [
				`Search results for "${details.query}" (page ${details.page}, showing ${results.length} of ${details.totalResults} on this page):`,
				"",
			];
			for (const r of results) {
				const title = r.title?.trim() || "(no title)";
				const where = [r.site_name, r.date, r.publisher].filter(Boolean).join(" · ");
				lines.push(`${r.position ?? lines.length}. ${title}`);
				if (r.url) lines.push(`   ${r.url}`);
				if (where) lines.push(`   ${where}`);
				if (r.snippet?.trim()) lines.push(`   ${r.snippet.trim()}`);
				lines.push("");
			}

			return {
				content: [{ type: "text" as const, text: lines.join("\n").trimEnd() }],
				details,
			};
		},

		renderCall(args, theme) {
			const query = typeof args.query === "string" ? args.query : "";
			return new Text(theme.fg("toolTitle", theme.bold("websearch ")) + theme.fg("muted", query), 0, 0);
		},

		renderResult(result, options, theme) {
			const details = result.details as WebSearchDetails | WebErrorDetails | undefined;
			const text = result.content[0];
			const body = text?.type === "text" ? text.text : "";
			if (details && "error" in details) return new Text(theme.fg("warning", body), 0, 0);
			// Collapsed success shows nothing beyond the renderCall line; Ctrl+O expands.
			if (!options.expanded) return new Text("", 0, 0);
			return new Text(body, 0, 0);
		},
	});

	// --- webfetch --------------------------------------------------------

	const WebFetchParams = Type.Object({
		url: Type.String({ description: "http(s) URL to fetch and extract as readable content" }),
		format: Type.Optional(
			Type.Union([Type.Literal("markdown"), Type.Literal("html")], {
				description: "Extraction format (default: markdown)",
			}),
		),
	});

	pi.registerTool({
		name: "webfetch",
		label: "Web Fetch",
		description:
			"Fetch one URL via TinyFish and return its extracted content (markdown by default). Use to read a specific page found by websearch or named by the user.",
		promptSnippet: "Fetch a URL's content (TinyFish)",
		promptGuidelines: [
			"Use webfetch to read a specific URL in full; output is truncated at 30000 characters, so fetch only URLs you actually need.",
		],
		parameters: WebFetchParams,
		defaultActive: false,
		annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },

		async execute(_toolCallId, params, signal) {
			const { cfg } = loadConfig();
			const blocked = guard(cfg);
			if (blocked) return errorResult(blocked);

			const url = params.url.trim();
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				return errorResult(`Error: invalid URL: ${url}`);
			}
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				return errorResult(`Error: only http(s) URLs are supported: ${url}`);
			}
			const format = params.format ?? "markdown";

			const rotated = await requestWithRotation(cfg, (apiKey) =>
				fetchWithTimeout(
					FETCH_URL,
					{
						method: "POST",
						headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
						body: JSON.stringify({ urls: [url], format }),
					},
					signal,
					FETCH_TIMEOUT_MS,
				),
			);
			if (!rotated.ok) return rotationErrorResult("fetch", cfg, rotated);
			const bodyText = rotated.bodyText;

			let data: { results?: WebFetchResultItem[]; errors?: WebFetchErrorItem[]; request_id?: string };
			try {
				data = JSON.parse(bodyText);
			} catch {
				return errorResult("Error: TinyFish fetch returned a non-JSON response.");
			}

			const errors = data.errors ?? [];
			const first = data.results?.[0];
			const details: WebFetchDetails = {
				requestedUrl: url,
				finalUrl: first?.final_url,
				title: first?.title ?? undefined,
				truncated: false,
				totalChars: first?.text?.length ?? 0,
				errors,
			};

			if (!first) {
				const err = errors[0];
				const reason = err ? `${err.error ?? "unknown_error"}${err.status ? ` (HTTP ${err.status})` : ""}` : "no content returned";
				const requestId = data.request_id ? ` (request_id: ${data.request_id})` : "";
				return errorResult(`Error: failed to fetch ${url}: ${reason}${requestId}`);
			}

			const text = first.text ?? "";
			const truncated = text.length > MAX_FETCH_CHARS;
			details.truncated = truncated;
			const body = truncated ? text.slice(0, MAX_FETCH_CHARS) : text;

			const headerLines = [`URL: ${first.final_url ?? url}`];
			if (first.title) headerLines.push(`Title: ${first.title}`);
			if (first.description) headerLines.push(`Description: ${first.description}`);

			const notes: string[] = [];
			if (truncated) notes.push(`[truncated: showing first ${MAX_FETCH_CHARS} of ${text.length} characters]`);
			if (!text.trim()) notes.push("[empty content]");
			for (const e of errors) notes.push(`[fetch error for ${e.url ?? url}: ${e.error ?? "unknown_error"}${e.status ? ` (HTTP ${e.status})` : ""}]`);

			return {
				content: [
					{
						type: "text" as const,
						text: [...headerLines, "", body, ...(notes.length ? ["", ...notes] : [])].join("\n"),
					},
				],
				details,
			};
		},

		renderCall(args, theme) {
			const url = typeof args.url === "string" ? args.url : "";
			return new Text(theme.fg("toolTitle", theme.bold("webfetch ")) + theme.fg("muted", url), 0, 0);
		},

		renderResult(result, options, theme) {
			const details = result.details as WebFetchDetails | WebErrorDetails | undefined;
			const text = result.content[0];
			const body = text?.type === "text" ? text.text : "";
			if (details && "error" in details) return new Text(theme.fg("warning", body), 0, 0);
			// Collapsed success shows nothing beyond the renderCall line; Ctrl+O expands.
			if (!options.expanded) return new Text("", 0, 0);
			return new Text(body, 0, 0);
		},
	});

	// --- /web command ------------------------------------------------------

	const USAGE = "Usage: /web | /web on | /web off | /web key [add <key>|list|remove <n>|clear|<key>]";

	function activeKeyPosition(cfg: WebConfig): number {
		return cfg.apiKeys.length === 0 ? -1 : ((currentKeyIndex % cfg.apiKeys.length) + cfg.apiKeys.length) % cfg.apiKeys.length;
	}

	function showStatus(cfg: WebConfig, ctx: ExtensionContext): void {
		const active = pi.getActiveTools();
		const toolsActive = TOOL_NAMES.every((t) => active.includes(t));
		const configState = !cfg.enabled ? "off" : hasKeys(cfg) ? "on" : "on (no API keys — tools inactive)";
		const state = webFlagExplicit
			? `${webFlagOverride && hasKeys(cfg) ? "on" : "off"} (this session only, --web flag; persisted config: ${configState})`
			: webFlagOverride === false
				? `off (CLI default for this run; persisted config: ${configState})`
				: configState;
		const activePos = activeKeyPosition(cfg);
		const keysLine = hasKeys(cfg)
			? `API keys: ${cfg.apiKeys.length} configured (active #${activePos + 1} ${maskedKey(cfg.apiKeys[activePos])}; stored in ${configPath()})`
			: `API keys: none configured (stored in ${configPath()})`;
		ctx.ui.notify(
			[
				`Web tools: ${state}`,
				keysLine,
				`Tools active: ${toolsActive ? "websearch, webfetch" : "none"}`,
				"Use /web on, /web off, /web key to change.",
			].join("\n"),
			"info",
		);
	}

	function addApiKey(cfg: WebConfig, key: string, ctx: ExtensionContext): void {
		const trimmed = key.trim();
		if (!trimmed) {
			ctx.ui.notify("API key must not be empty; no change made.", "warning");
			return;
		}
		if (cfg.apiKeys.includes(trimmed)) {
			ctx.ui.notify(`TinyFish API key ${maskedKey(trimmed)} is already configured.`, "info");
			return;
		}
		cfg.apiKeys.push(trimmed);
		saveConfig(cfg);
		applyState(cfg, ctx);
		const suffix = webFlagExplicit
			? webFlagOverride
				? "Web tools are active for this session."
				: "Web tools remain off for this session (--web flag)."
			: cfg.enabled
				? "Web tools are active."
				: "Run /web on to enable websearch and webfetch.";
		ctx.ui.notify(`TinyFish API key added (${maskedKey(trimmed)}); ${cfg.apiKeys.length} configured. ${suffix}`, "info");
	}

	function listApiKeys(cfg: WebConfig, ctx: ExtensionContext): void {
		if (!hasKeys(cfg)) {
			ctx.ui.notify("No TinyFish API keys configured. Run /web key to add one.", "warning");
			return;
		}
		const activePos = activeKeyPosition(cfg);
		const lines = cfg.apiKeys.map((k, i) => `${i + 1}. ${maskedKey(k)}${i === activePos ? " (active this session)" : ""}`);
		ctx.ui.notify([`TinyFish API keys (stored in ${configPath()}):`, ...lines].join("\n"), "info");
	}

	function removeApiKey(cfg: WebConfig, rawIndex: string, ctx: ExtensionContext): void {
		const n = Number(rawIndex);
		if (!Number.isInteger(n) || n < 1 || n > cfg.apiKeys.length) {
			ctx.ui.notify(`No API key #${rawIndex}. Run /web key list to see the configured keys.`, "error");
			return;
		}
		const index = n - 1;
		const [removed] = cfg.apiKeys.splice(index, 1);
		if (cfg.apiKeys.length === 0) currentKeyIndex = 0;
		else if (index < currentKeyIndex) currentKeyIndex -= 1;
		if (cfg.apiKeys.length > 0) currentKeyIndex %= cfg.apiKeys.length;
		saveConfig(cfg);
		applyState(cfg, ctx);
		ctx.ui.notify(
			`TinyFish API key #${n} (${maskedKey(removed)}) removed; ${cfg.apiKeys.length} configured.`,
			"info",
		);
	}

	type KeyPanelSelection = { type: "key"; index: number } | { type: "add" };

	/** Panel cursor position, preserved across panel -> dialog -> panel trips. */
	interface KeyPanelState {
		selectedIndex: number;
	}

	/** Management panel for `/web key`: one row per key plus an Add row. */
	class WebKeyPanel extends Container {
		readonly capturesViewportInput = true;
		private static readonly MAX_VISIBLE = 10;
		private keys: string[];
		private activePos: number;
		private rowCount: number;
		private selectedIndex: number;
		private theme: Theme;
		private keybindings: KeybindingsManager;
		private done: (selection: KeyPanelSelection | null) => void;
		private state: KeyPanelState;
		private listContainer = new Container();

		constructor(
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (selection: KeyPanelSelection | null) => void,
			cfg: WebConfig,
			activePos: number,
			state: KeyPanelState,
		) {
			super();
			this.theme = theme;
			this.keybindings = keybindings;
			this.done = done;
			this.keys = cfg.apiKeys;
			this.activePos = activePos;
			this.state = state;
			this.rowCount = cfg.apiKeys.length + 1;
			this.selectedIndex = Math.max(0, Math.min(state.selectedIndex, this.rowCount - 1));

			this.addChild(new Text(theme.fg("accent", "TinyFish API keys"), 0, 0));
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("muted", "The ✓ key is the active rotation start for this session (not persisted)."), 0, 0));
			this.addChild(new Spacer(1));
			this.addChild(this.listContainer);
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("dim", "  ↑↓ navigate · enter select · esc close"), 0, 0));
			this.updateList();
		}

		private confirmSelected(): void {
			if (this.selectedIndex < this.keys.length) this.done({ type: "key", index: this.selectedIndex });
			else this.done({ type: "add" });
		}

		private updateList(): void {
			const theme = this.theme;
			const maxVisible = WebKeyPanel.MAX_VISIBLE;
			this.listContainer.clear();
			if (this.keys.length === 0) {
				this.listContainer.addChild(new Text(theme.fg("muted", "  No API keys configured."), 0, 0));
			}
			const startIndex = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.rowCount - maxVisible));
			const endIndex = Math.min(startIndex + maxVisible, this.rowCount);
			for (let i = startIndex; i < endIndex; i++) {
				const isSelected = i === this.selectedIndex;
				const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
				if (i < this.keys.length) {
					const keyText = isSelected ? theme.fg("accent", maskedKey(this.keys[i])) : maskedKey(this.keys[i]);
					const activeMarker = i === this.activePos ? theme.fg("accent", " ✓") : "";
					this.listContainer.addChild(new Text(`${cursor}${i + 1}. ${keyText}${activeMarker}`, 0, 0));
				} else {
					const addText = isSelected ? theme.fg("accent", "+ Add a key…") : theme.fg("muted", "+ Add a key…");
					this.listContainer.addChild(new Text(`  ${addText}`, 0, 0));
				}
			}
			if (startIndex > 0 || endIndex < this.rowCount) {
				this.listContainer.addChild(new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.rowCount})`), 0, 0));
			}
			this.listContainer.addChild(new Spacer(1));
			const detail =
				this.selectedIndex < this.keys.length
					? `  #${this.selectedIndex + 1} ${maskedKey(this.keys[this.selectedIndex])} · stored in ${configPath()}`
					: "  Add a new TinyFish API key";
			this.listContainer.addChild(new Text(theme.fg("muted", detail), 0, 0));
			this.state.selectedIndex = this.selectedIndex;
		}

		handleInput(data: string): void {
			const kb = this.keybindings;
			const pageIndex = getSelectPageIndex(kb, data, this.selectedIndex, this.rowCount, WebKeyPanel.MAX_VISIBLE);
			if (kb.matches(data, "tui.select.up")) {
				this.selectedIndex = this.selectedIndex === 0 ? this.rowCount - 1 : this.selectedIndex - 1;
				this.updateList();
			} else if (kb.matches(data, "tui.select.down")) {
				this.selectedIndex = this.selectedIndex === this.rowCount - 1 ? 0 : this.selectedIndex + 1;
				this.updateList();
			} else if (pageIndex !== undefined) {
				if (pageIndex === this.selectedIndex) return;
				this.selectedIndex = pageIndex;
				this.updateList();
			} else if (kb.matches(data, "tui.select.confirm")) {
				this.confirmSelected();
			} else if (kb.matches(data, "tui.select.cancel")) {
				this.done(null);
			}
		}
	}

	pi.registerCommand("web", {
		description: "Web tools (TinyFish): status, /web on|off master switch, /web key for the management panel",
		handler: async (args, ctx) => {
			const { cfg, parseError } = loadConfig();
			if (parseError) {
				ctx.ui.notify(`Warning: could not parse ${configPath()} (${parseError}); treating web tools as disabled. Fix or delete the file.`, "warning");
			}

			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length === 0) {
				showStatus(cfg, ctx);
				return;
			}

			const sub = parts[0].toLowerCase();

			if (sub === "on") {
				if (!hasKeys(cfg)) {
					ctx.ui.notify("No TinyFish API keys set. Run /web key first; web tools remain disabled.", "warning");
					return;
				}
				if (webFlagExplicit) {
					webFlagOverride = true;
					applyState(cfg, ctx);
					ctx.ui.notify("Web tools enabled for this session only (--web flag present; persisted config unchanged).", "info");
					return;
				}
				cfg.enabled = true;
				saveConfig(cfg);
				applyState(cfg, ctx);
				ctx.ui.notify("Web tools enabled: websearch, webfetch.", "info");
				return;
			}

			if (sub === "off") {
				if (webFlagExplicit) {
					webFlagOverride = false;
					applyState(cfg, ctx);
					ctx.ui.notify("Web tools disabled for this session only (--web flag present; persisted config unchanged).", "info");
					return;
				}
				cfg.enabled = false;
				saveConfig(cfg);
				applyState(cfg, ctx);
				ctx.ui.notify("Web tools disabled.", "info");
				return;
			}

			if (sub === "key") {
				const rest = parts.slice(1);
				const keySub = rest[0]?.toLowerCase();
				if (keySub === "clear") {
					cfg.apiKeys = [];
					currentKeyIndex = 0;
					cfg.enabled = false;
					webFlagOverride = false;
					saveConfig(cfg);
					applyState(cfg, ctx);
					ctx.ui.notify("TinyFish API keys cleared; web tools disabled.", "info");
					return;
				}
				if (keySub === "list") {
					listApiKeys(cfg, ctx);
					return;
				}
				if (keySub === "add") {
					if (rest.length < 2) {
						ctx.ui.notify(`No key given.\n${USAGE}`, "error");
						return;
					}
					addApiKey(cfg, rest.slice(1).join(" "), ctx);
					return;
				}
				if (keySub === "remove") {
					if (rest.length < 2) {
						ctx.ui.notify(`No key number given.\n${USAGE}`, "error");
						return;
					}
					removeApiKey(cfg, rest[1], ctx);
					return;
				}
				if (rest.length > 0) {
					addApiKey(cfg, rest.join(" "), ctx);
					return;
				}
				// Bare /web key: management panel in the TUI (Esc in the panel
				// exits; returning from add/delete/make-active goes back to
				// the panel). Outside the TUI, fall back to the plain prompt.
				if (ctx.mode !== "tui") {
					if (!ctx.hasUI) {
						ctx.ui.notify("UI not available here. Add the key with /web key <value>.", "error");
						return;
					}
					const entered = await ctx.ui.input("TinyFish API key", "Paste your TinyFish API key");
					if (entered === undefined || !entered.trim()) {
						ctx.ui.notify("No change: no API key entered.", "info");
						return;
					}
					addApiKey(cfg, entered, ctx);
					return;
				}
				const panelState: KeyPanelState = { selectedIndex: Math.max(0, activeKeyPosition(cfg)) };
				for (;;) {
					const { cfg: freshCfg, parseError: freshParseError } = loadConfig();
					if (freshParseError) {
						ctx.ui.notify(`Warning: could not parse ${configPath()} (${freshParseError}); fix or delete the file.`, "warning");
						return;
					}
					const selection = await ctx.ui.custom<KeyPanelSelection | null>((_tui, theme, keybindings, done) =>
						new WebKeyPanel(theme, keybindings, done, freshCfg, activeKeyPosition(freshCfg), panelState),
					);
					if (!selection) return;
					if (selection.type === "add") {
						const entered = await ctx.ui.input("TinyFish API key", "Paste your TinyFish API key");
						if (entered === undefined || !entered.trim()) continue;
						addApiKey(freshCfg, entered, ctx);
						continue;
					}
					const keyLabel = `#${selection.index + 1} ${maskedKey(freshCfg.apiKeys[selection.index] ?? "")}`;
					const action = await ctx.ui.select(`TinyFish API key ${keyLabel}`, [
						"Delete this key",
						"Make active (this session)",
						"Cancel",
					]);
					if (action === undefined || action === "Cancel") continue;
					if (action === "Make active (this session)") {
						currentKeyIndex = selection.index;
						ctx.ui.notify(`Key ${keyLabel} is now the active rotation start for this session (not persisted).`, "info");
						continue;
					}
					const confirmed = await ctx.ui.confirm(`Delete TinyFish API key ${keyLabel}?`, "It will be removed from web.json.");
					if (!confirmed) continue;
					removeApiKey(freshCfg, String(selection.index + 1), ctx);
				}
			}

			ctx.ui.notify(`Unknown /web subcommand "${parts[0]}".\n${USAGE}`, "error");
		},
	});

	// --- session start -----------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		const parsedFlag = parseWebFlag(pi.getFlag("web"));
		webFlagExplicit = parsedFlag !== undefined;
		webFlagOverride =
			parsedFlag ?? (ctx.mode === "print" || ctx.mode === "json" ? false : undefined);

		const { cfg, parseError } = loadConfig();
		if (parseError) {
			ctx.ui.notify(`Warning: could not parse ${configPath()} (${parseError}); web tools disabled. Fix or delete the file.`, "warning");
			ctx.ui.setStatus("web", undefined);
			return;
		}
		if (webFlagOverride === true && !hasKeys(cfg)) {
			ctx.ui.notify("Web tools were requested via --web but no TinyFish API keys are set. Run /web key to add one.", "warning");
		} else if (webFlagOverride === undefined && cfg.enabled && !hasKeys(cfg)) {
			ctx.ui.notify("Web tools are marked enabled but no TinyFish API keys are set. Run /web key to add one.", "warning");
		}
		applyState(cfg, ctx);
	});
}
