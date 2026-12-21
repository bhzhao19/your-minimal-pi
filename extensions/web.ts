/**
 * Web Tools - TinyFish-backed websearch/webfetch, behind one master switch.
 *
 * Both tools share a single switch and a single TinyFish API key, stored in
 * `~/.pi/agent/web.json` (`{ "enabled": boolean, "apiKey": string }`). The
 * file is machine-local secret state: install.sh never creates or overwrites
 * it, and .gitignore keeps it out of the repo.
 *
 * Usage (pi command):
 * - `/web`            - show status (switch, masked key, active tools)
 * - `/web on|off`     - master switch for both tools, persisted immediately
 * - `/web key`        - prompt for the TinyFish API key (TUI input dialog)
 * - `/web key <value>`- set the key directly (value lands in the transcript)
 * - `/web key clear`  - remove the key and disable the web tools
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
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const TOOL_NAMES = ["websearch", "webfetch"] as const;
const SEARCH_URL = "https://api.search.tinyfish.ai";
const FETCH_URL = "https://api.fetch.tinyfish.ai";
const SEARCH_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 150_000;
const MAX_FETCH_CHARS = 30_000;

interface WebConfig {
	enabled: boolean;
	apiKey: string;
}

const DEFAULT_CONFIG: WebConfig = { enabled: false, apiKey: "" };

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
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<WebConfig>;
		return {
			cfg: {
				enabled: raw.enabled === true,
				apiKey: typeof raw.apiKey === "string" ? raw.apiKey.trim() : "",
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
		if (webFlagOverride !== undefined) return webFlagOverride && cfg.apiKey.length > 0;
		return cfg.enabled && cfg.apiKey.length > 0;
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
		if (!cfg.apiKey) {
			return "Error: no TinyFish API key configured. Run /web key to set one.";
		}
		return null;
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

			let response: Response;
			try {
				response = await fetchWithTimeout(
					`${SEARCH_URL}?${searchParams.toString()}`,
					{ method: "GET", headers: { "X-API-Key": cfg.apiKey } },
					signal,
					SEARCH_TIMEOUT_MS,
				);
			} catch (err) {
				return errorResult(`Error: websearch request failed: ${err instanceof Error ? err.message : String(err)}`);
			}

			const bodyText = await response.text();
			if (!response.ok) {
				const snippet = bodyText.slice(0, 500).replaceAll(cfg.apiKey, "****");
				return errorResult(
					`Error: TinyFish search failed (HTTP ${response.status}): ${snippet || response.statusText}.${httpErrorHint(response.status)}`,
				);
			}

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

			let response: Response;
			try {
				response = await fetchWithTimeout(
					FETCH_URL,
					{
						method: "POST",
						headers: { "X-API-Key": cfg.apiKey, "Content-Type": "application/json" },
						body: JSON.stringify({ urls: [url], format }),
					},
					signal,
					FETCH_TIMEOUT_MS,
				);
			} catch (err) {
				return errorResult(`Error: webfetch request failed: ${err instanceof Error ? err.message : String(err)}`);
			}

			const bodyText = await response.text();
			if (!response.ok) {
				const snippet = bodyText.slice(0, 500).replaceAll(cfg.apiKey, "****");
				return errorResult(
					`Error: TinyFish fetch failed (HTTP ${response.status}): ${snippet || response.statusText}.${httpErrorHint(response.status)}`,
				);
			}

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

	const USAGE = "Usage: /web | /web on | /web off | /web key [value|clear]";

	function showStatus(cfg: WebConfig, ctx: ExtensionContext): void {
		const active = pi.getActiveTools();
		const toolsActive = TOOL_NAMES.every((t) => active.includes(t));
		const configState = !cfg.enabled ? "off" : cfg.apiKey ? "on" : "on (no API key — tools inactive)";
		const state = webFlagExplicit
			? `${webFlagOverride && cfg.apiKey ? "on" : "off"} (this session only, --web flag; persisted config: ${configState})`
			: webFlagOverride === false
				? `off (CLI default for this run; persisted config: ${configState})`
				: configState;
		ctx.ui.notify(
			[
				`Web tools: ${state}`,
				`API key: ${maskedKey(cfg.apiKey)} (stored in ${configPath()})`,
				`Tools active: ${toolsActive ? "websearch, webfetch" : "none"}`,
				"Use /web on, /web off, /web key to change.",
			].join("\n"),
			"info",
		);
	}

	function setApiKey(cfg: WebConfig, key: string, ctx: ExtensionContext): void {
		const trimmed = key.trim();
		if (!trimmed) {
			ctx.ui.notify("API key must not be empty; no change made.", "warning");
			return;
		}
		cfg.apiKey = trimmed;
		saveConfig(cfg);
		applyState(cfg, ctx);
		const suffix = webFlagExplicit
			? webFlagOverride
				? "Web tools are active for this session."
				: "Web tools remain off for this session (--web flag)."
			: cfg.enabled
				? "Web tools are active."
				: "Run /web on to enable websearch and webfetch.";
		ctx.ui.notify(`TinyFish API key saved (${maskedKey(trimmed)}). ${suffix}`, "info");
	}

	pi.registerCommand("web", {
		description: "Web tools (TinyFish): status, /web on|off master switch, /web key [value|clear]",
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
				if (!cfg.apiKey) {
					ctx.ui.notify("No TinyFish API key set. Run /web key first; web tools remain disabled.", "warning");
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
				if (rest.length > 0 && rest[0].toLowerCase() === "clear") {
					cfg.apiKey = "";
					cfg.enabled = false;
					webFlagOverride = false;
					saveConfig(cfg);
					applyState(cfg, ctx);
					ctx.ui.notify("TinyFish API key cleared; web tools disabled.", "info");
					return;
				}
				if (rest.length > 0) {
					setApiKey(cfg, rest.join(" "), ctx);
					return;
				}
				if (!ctx.hasUI) {
					ctx.ui.notify("UI not available here. Set the key with /web key <value>.", "error");
					return;
				}
				const entered = await ctx.ui.input("TinyFish API key", "Paste your TinyFish API key");
				if (entered === undefined || !entered.trim()) {
					ctx.ui.notify("No change: no API key entered.", "info");
					return;
				}
				setApiKey(cfg, entered, ctx);
				return;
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
		if (webFlagOverride === true && !cfg.apiKey) {
			ctx.ui.notify("Web tools were requested via --web but no TinyFish API key is set. Run /web key to set one.", "warning");
		} else if (webFlagOverride === undefined && cfg.enabled && !cfg.apiKey) {
			ctx.ui.notify("Web tools are marked enabled but no TinyFish API key is set. Run /web key to set one.", "warning");
		}
		applyState(cfg, ctx);
	});
}
