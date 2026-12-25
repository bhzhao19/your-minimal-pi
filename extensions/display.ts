/**
 * Display-layer extension: per-turn generation-TPS summary line plus one-line
 * collapsed rendering for every tool call.
 *
 * TPS: after each agent run, append a durable `tps` session entry with the
 * generation speed (model streaming time only, excluding tool execution) and
 * token counts. The entry is not sent to the LLM and is re-rendered when a
 * session is resumed.
 *
 * Compact rendering: with Ctrl+O off every collapsed tool's content occupies
 * a single visible line. `display.ts` uses `pi.registerToolRenderer()` as a
 * catch-all resolver:
 * - official built-in tools (`read`, `write`, `edit`, `bash`, `powershell`,
 *   `grep`, `find`, `ls`) get dedicated compact summaries;
 * - extension, third-party, MCP, and not-yet-registered tools reuse the first
 *   line of their own collapsed renderer when one exists, otherwise they get a
 *   generic `name key=value ...` line;
 * - result summaries and errors are stashed in the row's render state and
 *   redrawn inline on the call line, while the result slot itself renders
 *   empty. This keeps the whole tool row to one line, including errors and
 *   final summaries.
 *
 * Expanded (Ctrl+O) rendering delegates to the tool's original renderers
 * unchanged, so full diffs, command output, search results, questionnaire
 * answers, and error text remain available. Execution, schemas, and prompts
 * are untouched.
 *
 * A `OneLineText` component truncates by terminal visible width, so narrow
 * terminals cannot wrap a collapsed row into two lines.
 *
 * `registerToolRenderer` only exists on newer pi versions; on older ones the
 * compact renderer is skipped and TPS tracking still runs normally.
 */

import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Container, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";

function isAssistantMessage(message: unknown): message is AssistantMessage {
	if (!message || typeof message !== "object") return false;
	const role = (message as { role?: unknown }).role;
	return role === "assistant";
}

function hasThinkingBlock(message: AssistantMessage): boolean {
	return (
		Array.isArray(message.content) &&
		message.content.some((block) => (block as { type?: unknown }).type === "thinking")
	);
}

function streamedThinkingChars(message: AssistantMessage): number {
	if (!Array.isArray(message.content)) return 0;
	let total = 0;
	for (const block of message.content) {
		const b = block as { type?: unknown; thinking?: unknown; text?: unknown };
		if (b.type !== "thinking") continue;
		total += typeof b.thinking === "string" ? b.thinking.length : typeof b.text === "string" ? b.text.length : 0;
	}
	return total;
}

// Above this implied decode rate a step's tokens must have been generated
// before its first streamed update (buffered delivery), so its decode
// window alone cannot be trusted.
const MAX_DECODE_TOKENS_PER_SECOND = 3_000;

interface TpsEntryData {
	text: string;
	tps: number;
	output: number;
	reasoning: number;
	durationMs: number;
	usedRequestWindow: boolean;
	timestamp: number;
}

interface StepTiming {
	windowStartMs: number;
	firstTokenMs?: number;
	streamedMs: number;
	tokens: number;
	reasoningTokens: number;
	thinkingChars: number;
}

function messageKey(message: unknown): string {
	const id = (message as { id?: unknown }).id;
	return typeof id === "string" && id.length > 0 ? id : "__pending__";
}

// --- compact collapsed tool rendering ---------------------------------------

const MAX_PATH_CHARS = 40;
const MAX_COMMAND_CHARS = 80;
const MAX_ERROR_CHARS = 100;
const MAX_GENERIC_ARGS_CHARS = 120;
// Render a component at a practically unwrapped width to inspect its first
// logical line (e.g. an extension's own renderCall output).
const LOGICAL_RENDER_WIDTH = 100_000;

type RenderCallFn = NonNullable<ToolRenderers["renderCall"]>;
type RenderResultFn = NonNullable<ToolRenderers["renderResult"]>;
type CallArgs = Parameters<RenderCallFn>[0];
type CallTheme = Parameters<RenderCallFn>[1];
type CallContext = Parameters<RenderCallFn>[2];
type ResultArg = Parameters<RenderResultFn>[0];
type ResultOptions = Parameters<RenderResultFn>[1];
type ResultTheme = Parameters<RenderResultFn>[2];
type ResultContext = Parameters<RenderResultFn>[3];

/**
 * A component that always renders at most one line. Used for collapsed tool
 * rows so long content truncates by visible width instead of wrapping.
 */
class OneLineText implements Component {
	private text: string;
	private paddingX: number;
	private bgFn?: (text: string) => string;

	constructor(text = "", paddingX = 0, bgFn?: (text: string) => string) {
		this.text = text;
		this.paddingX = paddingX;
		this.bgFn = bgFn;
	}

	setText(text: string): void {
		this.text = text;
	}

	invalidate(): void {}

	render(width: number): readonly string[] {
		if (!this.text || this.text.trim() === "" || width <= 0) return [];
		const normalized = this.text.replace(/\t/g, "   ").replace(/\r?\n/g, " ");
		if (this.paddingX === 0 && !this.bgFn) {
			return [truncateToWidth(normalized, width, "…")];
		}
		// self-rendered shells do their own horizontal padding/background.
		const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
		const contentWidth = Math.max(1, width - paddingX * 2);
		const line = truncateToWidth(normalized, contentWidth, "…", true);
		const full = `${" ".repeat(paddingX)}${line}${" ".repeat(paddingX)}`;
		return [this.bgFn ? this.bgFn(full) : full];
	}
}

type SummaryTone = "muted" | "warning" | "raw";

interface CompactSummary {
	text: string;
	tone: SummaryTone;
	error?: boolean;
}

interface CompactState extends Partial<CompactSummary> {
	partial?: boolean;
}

type RowStyle = {
	renderCall: (args: CallArgs, theme: CallTheme, context: CallContext) => string;
	renderResult: (result: ResultArg, theme: ResultTheme, context: ResultContext) => CompactSummary | undefined;
};

// --- shared helpers --------------------------------------------------------

function str(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function titleLine(theme: CallTheme | ResultTheme, name: string, suffix: string): string {
	const title = theme.fg("toolTitle", theme.bold(name));
	return suffix ? `${title} ${theme.fg("muted", suffix)}` : title;
}

function truncateTail(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function flattenWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Path relative to the session cwd, left-truncated (file name kept) when long. */
function displayPath(raw: unknown, cwd: string): string {
	const rawPath = str(raw);
	if (!rawPath) return "...";
	const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
	let rel = relative(cwd, abs).split(sep).join("/");
	if (!rel) rel = abs === cwd ? "." : basename(abs);
	if (rel.length <= MAX_PATH_CHARS) return rel;
	const tail = rel.slice(-(MAX_PATH_CHARS - 1));
	const cut = tail.indexOf("/");
	return `…${cut >= 0 ? tail.slice(cut + 1) : tail}`;
}

function countLines(text: string): number {
	if (!text) return 0;
	const lines = text.split("\n").length;
	return text.endsWith("\n") ? lines - 1 : lines;
}

function resultText(result: ResultArg): string {
	return result.content
		.filter((c) => c.type === "text")
		.map((c) => (c.type === "text" ? c.text : ""))
		.join("\n");
}

function firstContentLine(text: string): string {
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed) return truncateTail(trimmed, MAX_ERROR_CHARS);
	}
	return "";
}

function errorSummary(text: string): CompactSummary {
	return { text, tone: "warning", error: true };
}

function emptyComponent(): Component {
	return new OneLineText("");
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function plural(n: number, singular: string, pluralForm: string): string {
	return `${n} ${n === 1 ? singular : pluralForm}`;
}

function detailsOf(result: ResultArg): Record<string, unknown> {
	return (result.details ?? {}) as Record<string, unknown>;
}

function isTruncated(details: Record<string, unknown>): boolean {
	const truncation = details.truncation as { truncated?: boolean } | undefined;
	return Boolean(
		truncation?.truncated || details.matchLimitReached || details.resultLimitReached ||
		details.entryLimitReached || details.linesTruncated,
	);
}

function firstRenderedLine(component: Component): string {
	try {
		for (const line of component.render(LOGICAL_RENDER_WIDTH)) {
			if (line.trim() !== "") return line.replace(/\r?\n/g, " ").trimEnd();
		}
	} catch {
		// fall through to the generic renderer
	}
	return "";
}

/** Give a delegated original renderer a fresh component slot so it cannot
 * mistake our OneLineText for its own cached component type. */
function freshRenderContext<T extends { lastComponent?: Component }>(context: T): T {
	return { ...context, lastComponent: undefined };
}

function compactStateEquals(a: CompactState | undefined, b: CompactState | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.partial === b.partial && a.text === b.text && a.tone === b.tone && a.error === b.error;
}

function setCompactState(context: CallContext | ResultContext, next: CompactState | undefined): void {
	const prev = context.state?.displayCompact as CompactState | undefined;
	if (compactStateEquals(prev, next)) return;
	if (!context.state) context.state = {};
	if (next === undefined) delete context.state.displayCompact;
	else context.state.displayCompact = next;
	context.invalidate();
}

function appendCompactState(line: string, state: CompactState | undefined, theme: CallTheme): string {
	if (!state) return line;
	if (state.partial) return `${line} ${theme.fg("dim", "· …")}`;
	if (!state.text) return line;
	const separator = theme.fg("dim", "·");
	if (state.tone === "muted") return `${line} ${separator} ${theme.fg("muted", state.text)}`;
	if (state.tone === "warning") {
		const body = state.error ? `✗ ${state.text}` : state.text;
		return `${line} ${separator} ${theme.fg("warning", body)}`;
	}
	const prefix = state.error ? `${theme.fg("warning", "✗")} ` : "";
	return `${line} ${separator} ${prefix}${state.text}`;
}

// --- per-tool collapsed styles ----------------------------------------------

function readRange(args: CallArgs): string {
	const parse = (v: unknown): number | undefined => {
		const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
		return typeof n === "number" && Number.isFinite(n) ? n : undefined;
	};
	const offset = parse(args?.offset);
	const limit = parse(args?.limit);
	if (offset === undefined && limit === undefined) return "";
	const start = offset ?? 1;
	return limit === undefined ? `:${start}` : `:${start}-${start + limit - 1}`;
}

function shellStyle(prompt: string): RowStyle {
	return {
		renderCall(args, theme) {
			const command = str(args?.command) ?? "";
			const firstLine = command.split("\n").find((l) => l.trim())?.trim() ?? "...";
			const timeout = typeof args?.timeout === "number" ? ` (timeout ${args.timeout}s)` : "";
			return titleLine(theme, prompt, `${truncateTail(firstLine, MAX_COMMAND_CHARS)}${timeout}`);
		},
		renderResult(result, theme, context) {
			if (context.isError) return errorSummary(firstContentLine(resultText(result)) || "Command failed");
			const parts: string[] = [];
			if (context.durationMs !== undefined) parts.push(`Took ${formatDuration(context.durationMs)}`);
			const lines = countLines(resultText(result).trim());
			if (lines > 0) parts.push(plural(lines, "line", "lines"));
			if (isTruncated(detailsOf(result))) parts.push("truncated");
			return parts.length > 0 ? { text: parts.join(" · "), tone: "muted" } : undefined;
		},
	};
}

const STYLES: Record<string, RowStyle> = {
	read: {
		renderCall(args, theme, context) {
			const path = displayPath(args?.path ?? args?.file_path, context.cwd);
			return titleLine(theme, "read", `${path}${readRange(args)}`);
		},
		renderResult(result, _theme, context) {
			if (context.isError) return errorSummary(firstContentLine(resultText(result)) || "Error");
			const unsupported = detailsOf(result).imageUnsupportedByModel;
			if (typeof unsupported === "string") {
				return {
					text: `[${unsupported} does not support images; it saw a placeholder instead]`,
					tone: "warning",
				};
			}
			return undefined;
		},
	},

	write: {
		renderCall(args, theme, context) {
			const path = displayPath(args?.path ?? args?.file_path, context.cwd);
			const content = str(args?.content);
			const suffix = content === null ? path : `${path} · ${plural(countLines(content), "line", "lines")}`;
			return titleLine(theme, "write", suffix);
		},
		renderResult(result, _theme, context) {
			return context.isError ? errorSummary(firstContentLine(resultText(result)) || "Error") : undefined;
		},
	},

	edit: {
		renderCall(args, theme, context) {
			const path = displayPath(args?.path ?? args?.file_path, context.cwd);
			const edits = Array.isArray(args?.edits) ? args.edits.length : 0;
			return titleLine(theme, "edit", `${path} · ${plural(edits, "edit", "edits")}`);
		},
		renderResult(result, _theme, context) {
			if (context.isError) return errorSummary(firstContentLine(resultText(result)) || "Error");
			const diff = str(detailsOf(result).diff);
			if (!diff) return undefined;
			let added = 0;
			let removed = 0;
			for (const line of diff.split("\n")) {
				if (line.startsWith("+") && !line.startsWith("+++")) added++;
				else if (line.startsWith("-") && !line.startsWith("---")) removed++;
			}
			return { text: `+${added} −${removed}`, tone: "muted" };
		},
	},

	bash: shellStyle("$"),
	powershell: shellStyle("ps>"),

	grep: {
		renderCall(args, theme, context) {
			const pattern = str(args?.pattern) ?? "";
			const path = args?.path ? displayPath(args.path, context.cwd) : ".";
			const glob = str(args?.glob);
			return titleLine(theme, "grep", `/${pattern}/ in ${path}${glob ? ` (${glob})` : ""}`);
		},
		renderResult(result, _theme, context) {
			if (context.isError) return errorSummary(firstContentLine(resultText(result)) || "Error");
			const n = countLines(resultText(result).trim());
			const suffix = isTruncated(detailsOf(result)) ? " · truncated" : "";
			return { text: `${plural(n, "match", "matches")}${suffix}`, tone: "muted" };
		},
	},

	find: {
		renderCall(args, theme, context) {
			const pattern = str(args?.pattern) ?? "";
			const path = args?.path ? displayPath(args.path, context.cwd) : ".";
			return titleLine(theme, "find", `${pattern} in ${path}`);
		},
		renderResult(result, _theme, context) {
			if (context.isError) return errorSummary(firstContentLine(resultText(result)) || "Error");
			const n = countLines(resultText(result).trim());
			const suffix = isTruncated(detailsOf(result)) ? " · truncated" : "";
			return { text: `${plural(n, "result", "results")}${suffix}`, tone: "muted" };
		},
	},

	ls: {
		renderCall(args, theme, context) {
			const path = displayPath(args?.path ?? ".", context.cwd);
			const limit = typeof args?.limit === "number" ? ` (limit ${args.limit})` : "";
			return titleLine(theme, "ls", `${path}${limit}`);
		},
		renderResult(result, _theme, context) {
			if (context.isError) return errorSummary(firstContentLine(resultText(result)) || "Error");
			const n = countLines(resultText(result).trim());
			const suffix = isTruncated(detailsOf(result)) ? " · truncated" : "";
			return { text: `${plural(n, "entry", "entries")}${suffix}`, tone: "muted" };
		},
	},
};

// --- generic fallback for extension / third-party / unknown tools ----------

function genericArgValue(key: string, value: unknown, cwd: string): string {
	if ((key === "path" || key === "file_path") && typeof value === "string") return displayPath(value, cwd);
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return String(value);
	}
}

function genericArgsSuffix(args: CallArgs, cwd: string): string {
	if (args === null || args === undefined) return "";
	if (typeof args === "object" && !Array.isArray(args)) {
		const parts: string[] = [];
		for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
			if (value === undefined || value === null || value === "") continue;
			const text = flattenWhitespace(genericArgValue(key, value, cwd));
			if (text) parts.push(`${key}=${truncateTail(text, 50)}`);
		}
		return truncateTail(parts.join(" "), MAX_GENERIC_ARGS_CHARS);
	}
	const text = flattenWhitespace(genericArgValue("args", args, cwd));
	return text ? truncateTail(text, MAX_GENERIC_ARGS_CHARS) : "";
}

function genericCallLine(toolName: string, args: CallArgs, theme: CallTheme, context: CallContext): string {
	const suffix = genericArgsSuffix(args, context.cwd);
	return titleLine(theme, toolName, suffix);
}

function expandedGenericCall(toolName: string, args: CallArgs, theme: CallTheme): Component {
	const header = theme.fg("toolTitle", theme.bold(toolName));
	if (args === null || args === undefined) return new Text(header, 0, 0);
	const entries =
		typeof args === "object" && !Array.isArray(args)
			? Object.entries(args as Record<string, unknown>)
			: [["args", args] as [string, unknown]];
	if (entries.length === 0) return new Text(header, 0, 0);
	const lines = entries.map(([key, value]) => {
		const raw = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
		const text = raw.replace(/\t/g, "   ").replace(/\r/g, "");
		return `  ${key}: ${text.split("\n").join("\n    ")}`;
	});
	return new Text(`${header}\n${theme.fg("muted", lines.join("\n"))}`, 0, 0);
}

function expandedGenericResult(result: ResultArg, theme: ResultTheme, context: ResultContext): Component {
	const output = resultText(result);
	if (!output) return emptyComponent();
	return new Text(theme.fg(context.isError ? "warning" : "toolOutput", output), 0, 0);
}

function selfShellBg(
	theme: CallTheme | ResultTheme,
	context: { isPartial?: boolean; isError?: boolean },
): (text: string) => string {
	const token = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
	return (text) => theme.bg(token, text);
}

function collapsedCallComponent(
	toolName: string,
	style: RowStyle | undefined,
	builtin: ToolRenderers | undefined,
	args: CallArgs,
	theme: CallTheme,
	context: CallContext,
): Component {
	let line = "";
	if (style) {
		line = style.renderCall(args, theme, context);
	} else if (builtin?.renderCall) {
		try {
			line = firstRenderedLine(builtin.renderCall(args, theme, freshRenderContext(context)));
		} catch {
			line = "";
		}
	}
	if (!line) line = genericCallLine(toolName, args, theme, context);
	const state = context.state?.displayCompact as CompactState | undefined;
	line = appendCompactState(line, state, theme);
	const selfShell = builtin?.renderShell === "self";
	const paddingX = selfShell ? (context.outputPad ?? 0) : 0;
	const bgFn = selfShell ? selfShellBg(theme, context) : undefined;
	return new OneLineText(line, paddingX, bgFn);
}

function collapsedResultComponent(
	style: RowStyle | undefined,
	builtin: ToolRenderers | undefined,
	result: ResultArg,
	options: ResultOptions,
	theme: ResultTheme,
	context: ResultContext,
): Component {
	let nextState: CompactState | undefined;
	if (options.isPartial) {
		nextState = { partial: true };
	} else {
		let summary: CompactSummary | undefined;
		if (style) {
			summary = style.renderResult(result, theme, context);
		} else if (builtin?.renderResult) {
			let line = "";
			try {
				line = firstRenderedLine(
					builtin.renderResult(
						result,
						{ expanded: false, isPartial: false },
						theme,
						freshRenderContext(context),
					),
				);
			} catch {
				line = "";
			}
			if (line) summary = { text: line, tone: "raw", error: context.isError };
			else if (context.isError) summary = errorSummary(firstContentLine(resultText(result)) || "Error");
		} else if (context.isError) {
			summary = errorSummary(firstContentLine(resultText(result)) || "Error");
		} else {
			const first = firstContentLine(resultText(result));
			if (first) summary = { text: first, tone: "muted" };
		}
		nextState = summary;
	}
	setCompactState(context, nextState);
	return emptyComponent();
}

export default function displayExtension(pi: ExtensionAPI) {
	// Durable per-turn TPS line: stored as a custom session entry (not sent
	// to the LLM) and rendered in the transcript, so it survives exiting and
	// resuming the session instead of vanishing like a one-off notification.
	pi.registerEntryRenderer<TpsEntryData>("tps", (entry, { expanded }, theme) => {
		const data = entry.data ?? { text: "" };
		const container = new Container();
		container.addChild(new Text(theme.fg("muted", data.text), 0, 0));
		if (expanded) container.addChild(new Text(theme.fg("dim", JSON.stringify(data, null, 2)), 0, 0));
		return container;
	});

	let agentStartMs: number | null = null;
	// Per-message generation windows for the current run. Tool execution
	// falls between messages (before the toolResult ends), so starting each
	// window at the previous activity end excludes it while still including
	// dispatch, TTFT, and hidden reasoning before the first streamed update
	// - pi has no dispatch-time event, so this is the request-window start.
	let lastActivityEndMs: number | null = null;
	const steps: StepTiming[] = [];
	const spans = new Map<
		string,
		{ startMs: number; windowStartMs: number; firstUpdateMs?: number; lastUpdateMs?: number }
	>();
	// Messages without an id at message_start get a synthetic pending key;
	// later events for the same message may carry a real id (or vice versa),
	// so lookups fall back to the pending span and re-key it on adoption.
	let pendingKey: string | null = null;
	let pendingSeq = 0;

	function resolveSpan(message: unknown): { key: string; span: { startMs: number; windowStartMs: number; firstUpdateMs?: number; lastUpdateMs?: number } | undefined } {
		const key = messageKey(message);
		let span = spans.get(key);
		if (!span && pendingKey !== null) {
			span = spans.get(pendingKey);
			if (span && key !== "__pending__") {
				spans.delete(pendingKey);
				spans.set(key, span);
				pendingKey = key;
				return { key, span };
			}
			if (span) return { key: pendingKey, span };
		}
		return { key, span };
	}

	pi.on("agent_start", () => {
		agentStartMs = Date.now();
		lastActivityEndMs = agentStartMs;
		steps.length = 0;
		spans.clear();
		pendingKey = null;
	});

	pi.on("message_start", (event) => {
		if (!isAssistantMessage(event.message)) return;
		const rawKey = messageKey(event.message);
		const key = rawKey === "__pending__" ? `__pending__:${++pendingSeq}` : rawKey;
		if (key !== rawKey) pendingKey = key;
		const now = Date.now();
		spans.set(key, { startMs: now, windowStartMs: lastActivityEndMs ?? now });
	});

	pi.on("message_update", (event) => {
		if (!isAssistantMessage(event.message)) return;
		const now = Date.now();
		const resolved = resolveSpan(event.message);
		const span = resolved.span ?? { startMs: now, windowStartMs: lastActivityEndMs ?? now };
		if (span.firstUpdateMs === undefined) span.firstUpdateMs = now;
		span.lastUpdateMs = now;
		spans.set(resolved.key, span);
	});

	pi.on("message_end", (event) => {
		const now = Date.now();
		if (!isAssistantMessage(event.message)) {
			lastActivityEndMs = now;
			return;
		}
		const { key, span } = resolveSpan(event.message);
		spans.delete(key);
		if (pendingKey === key) pendingKey = null;
		lastActivityEndMs = now;
		if (!span) return;
		const usage = event.message.usage;
		steps.push({
			windowStartMs: span.windowStartMs,
			firstTokenMs: span.firstUpdateMs,
			streamedMs: span.lastUpdateMs ?? now,
			tokens: usage?.output || 0,
			reasoningTokens: typeof usage?.reasoning === "number" ? usage.reasoning : 0,
			thinkingChars: streamedThinkingChars(event.message),
		});
	});

	pi.on("agent_end", (event) => {
		if (agentStartMs === null) return;

		const elapsedMs = Date.now() - agentStartMs;
		agentStartMs = null;
		const runSteps = [...steps];
		steps.length = 0;
		lastActivityEndMs = null;
		spans.clear();
		pendingKey = null;
		if (elapsedMs <= 0) return;

		let input = 0;
		let output = 0;
		let rawOutput = 0;
		let reasoning = 0;
		let reasoningReported = false;
		let cacheRead = 0;
		let cacheWrite = 0;
		let totalTokens = 0;

		for (const message of event.messages) {
			if (!isAssistantMessage(message)) continue;
			input += message.usage.input || 0;
			// The displayed "out" count excludes reasoning that produced no
			// thinking block; the TPS numerator below uses raw usage.output.
			const msgReasoning = typeof message.usage.reasoning === "number" ? message.usage.reasoning : 0;
			if (typeof message.usage.reasoning === "number") reasoningReported = true;
			reasoning += msgReasoning;
			const countedOutput = (message.usage.output || 0) - (hasThinkingBlock(message) ? 0 : msgReasoning);
			output += Math.max(countedOutput, 0);
			rawOutput += message.usage.output || 0;
			cacheRead += message.usage.cacheRead || 0;
			cacheWrite += message.usage.cacheWrite || 0;
			totalTokens += message.usage.totalTokens || 0;
		}

		if (output <= 0) return;

		const wallSeconds = elapsedMs / 1000;
		// Per-step duration choice (mirrors OpenCode's tokensPerSecond): use
		// the decode window (first streamed token -> last streamed token)
		// unless the step has no first token, its reasoning streamed out of
		// view (fewer chars than reasoning tokens), or its implied decode
		// rate exceeds the burst cap - then use the request window
		// (window start -> last streamed token) instead. The numerator is
		// usage.output, which already includes reasoning tokens.
		let totalDurationMs = 0;
		let totalStepTokens = 0;
		let usedRequestWindow = false;
		for (const step of runSteps) {
			const request = Math.max(0, step.streamedMs - step.windowStartMs);
			const hiddenReasoning = step.reasoningTokens > 0 && step.thinkingChars < step.reasoningTokens;
			let duration: number;
			if (step.firstTokenMs === undefined || hiddenReasoning) {
				duration = request;
				usedRequestWindow = true;
			} else {
				const decode = Math.max(0, step.streamedMs - step.firstTokenMs);
				if (step.tokens > (decode / 1_000) * MAX_DECODE_TOKENS_PER_SECOND) {
					duration = request;
					usedRequestWindow = true;
				} else {
					duration = decode;
				}
			}
			totalDurationMs += duration;
			totalStepTokens += step.tokens;
		}
		const generationSeconds = totalDurationMs / 1000;
		const tokensPerSecond = totalDurationMs > 0 ? totalStepTokens / generationSeconds : rawOutput / wallSeconds;
		const durationText =
			generationSeconds > 0
				? `gen ${generationSeconds.toFixed(1)}s of ${wallSeconds.toFixed(1)}s wall${usedRequestWindow ? " (req)" : ""}`
				: `${wallSeconds.toFixed(1)}s`;
		const reasoningText = reasoningReported ? ` (reasoning ${reasoning.toLocaleString()})` : "";
		const message = `TPS ${tokensPerSecond.toFixed(1)} tok/s. out ${output.toLocaleString()}${reasoningText}, in ${input.toLocaleString()}, cache r/w ${cacheRead.toLocaleString()}/${cacheWrite.toLocaleString()}, total ${totalTokens.toLocaleString()}, ${durationText}`;
		pi.appendEntry<TpsEntryData>("tps", {
			text: message,
			tps: tokensPerSecond,
			output,
			reasoning,
			durationMs: totalDurationMs,
			usedRequestWindow,
			timestamp: Date.now(),
		});
	});

	registerCompactToolRenderers(pi);
}

function registerCompactToolRenderers(pi: ExtensionAPI): void {
	// Older pi versions have no registerToolRenderer; keep TPS tracking above
	// working and leave the built-in tool rendering untouched there.
	if (typeof pi.registerToolRenderer !== "function") return;

	pi.registerToolRenderer((toolName, next) => {
		const builtin = next();
		const style = STYLES[toolName];
		return {
			...(builtin ?? {}),
			renderCall(args, theme, context) {
				if (context.expanded) {
					if (builtin?.renderCall) {
						return builtin.renderCall(args, theme, freshRenderContext(context));
					}
					return expandedGenericCall(toolName, args, theme);
				}
				return collapsedCallComponent(toolName, style, builtin, args, theme, context);
			},
			renderResult(result, options, theme, context) {
				if (options.expanded) {
					if (builtin?.renderResult) {
						return builtin.renderResult(result, options, theme, freshRenderContext(context));
					}
					return expandedGenericResult(result, theme, context);
				}
				return collapsedResultComponent(style, builtin, result, options, theme, context);
			},
		};
	});
}
