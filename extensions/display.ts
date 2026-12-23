/**
 * Display-layer extension: per-turn generation-TPS summary line plus compact
 * collapsed rendering for the built-in tools.
 *
 * TPS: after each agent run, append a durable `tps` session entry with the
 * generation speed (model streaming time only, excluding tool execution) and
 * token counts. The entry is not sent to the LLM and is re-rendered when a
 * session is resumed.
 *
 * Compact rendering: the built-in renderers stay verbose even when collapsed
 * (Ctrl+O off): `write` prints the first lines of the content, `edit` prints
 * the full diff preview, `bash` prints the last output lines plus a timer
 * line, and `grep`/`find`/`ls` print up to 20 result lines. This extension
 * uses `pi.registerToolRenderer()` to replace only the collapsed presentation
 * of `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls` with a single
 * line each; the expanded presentation delegates to the built-in renderers
 * unchanged, so Ctrl+O still shows the full diff/output/highlighting.
 * Execution, schemas, and prompts are untouched.
 *
 * Collapsed formats (paths are shown relative to the session cwd and
 * truncated from the left; commands/errors truncated from the right):
 * - `read <path>[:start[-end]]`                       result: empty
 * - `write <path> · N lines`                           result: empty
 * - `edit <path> · K edits [+A −B]`                    result: empty
 * - `$ <command first line>`                           result: `Took Xs · N lines`
 * - `grep /<pattern>/ in <path>`                       result: `N matches`
 * - `find <pattern> in <path>`                         result: `N results`
 * - `ls <path>`                                        result: `N entries`
 *
 * Errors always show their first line in the result instead of the summary.
 * For `edit`, the +A/−B counts come from the result's `details.diff` (exact),
 * stashed in the shared render state so the call line can be redrawn with
 * them once execution finishes.
 *
 * `registerToolRenderer` only exists on newer pi versions; on older ones the
 * compact renderer is skipped and TPS tracking still runs normally.
 */

import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";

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

type RenderCallFn = NonNullable<ToolRenderers["renderCall"]>;
type RenderResultFn = NonNullable<ToolRenderers["renderResult"]>;
type CallArgs = Parameters<RenderCallFn>[0];
type CallTheme = Parameters<RenderCallFn>[1];
type CallContext = Parameters<RenderCallFn>[2];
type ResultArg = Parameters<RenderResultFn>[0];
type ResultOptions = Parameters<RenderResultFn>[1];
type ResultTheme = Parameters<RenderResultFn>[2];
type ResultContext = Parameters<RenderResultFn>[3];

// --- shared helpers --------------------------------------------------------

function str(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function titleLine(theme: CallTheme | ResultTheme, name: string, suffix: string): Text {
	const title = theme.fg("toolTitle", theme.bold(name));
	return new Text(suffix ? `${title} ${theme.fg("muted", suffix)}` : title, 0, 0);
}

function truncateTail(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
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

function errorLine(result: ResultArg, theme: ResultTheme, fallback = "Error"): Text {
	return new Text(theme.fg("warning", firstContentLine(resultText(result)) || fallback), 0, 0);
}

function emptyText(): Text {
	return new Text("", 0, 0);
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

type StylePair = {
	renderCall: (args: CallArgs, theme: CallTheme, context: CallContext) => Text;
	renderResult: (result: ResultArg, options: ResultOptions, theme: ResultTheme, context: ResultContext) => Text;
};

const STYLES: Record<string, StylePair> = {
	read: {
		renderCall(args, theme, context) {
			const path = displayPath(args?.path ?? args?.file_path, context.cwd);
			return titleLine(theme, "read", `${path}${readRange(args)}`);
		},
		renderResult(result, _options, theme, context) {
			if (context.isError) return errorLine(result, theme);
			const unsupported = detailsOf(result).imageUnsupportedByModel;
			if (typeof unsupported === "string") {
				return new Text(theme.fg("warning", `[${unsupported} does not support images; it saw a placeholder instead]`), 0, 0);
			}
			return emptyText();
		},
	},

	write: {
		renderCall(args: CallArgs, theme: CallTheme, context: CallContext) {
			const path = displayPath(args?.path ?? args?.file_path, context.cwd);
			const content = str(args?.content);
			const suffix = content === null ? path : `${path} · ${plural(countLines(content), "line", "lines")}`;
			return titleLine(theme, "write", suffix);
		},
		renderResult(result, _options, theme, context) {
			return context.isError ? errorLine(result, theme) : emptyText();
		},
	},

	edit: {
		renderCall(args: CallArgs, theme: CallTheme, context: CallContext) {
			const path = displayPath(args?.path ?? args?.file_path, context.cwd);
			const edits = Array.isArray(args?.edits) ? args.edits.length : 0;
			const counts = context.state?.compactEdit as { added: number; removed: number } | undefined;
			const diff = counts ? ` +${counts.added} −${counts.removed}` : "";
			return titleLine(theme, "edit", `${path} · ${plural(edits, "edit", "edits")}${diff}`);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return emptyText();
			if (context.isError) return errorLine(result, theme);
			const diff = str(detailsOf(result).diff);
			if (diff) {
				let added = 0;
				let removed = 0;
				for (const line of diff.split("\n")) {
					if (line.startsWith("+") && !line.startsWith("+++")) added++;
					else if (line.startsWith("-") && !line.startsWith("---")) removed++;
				}
				const prev = context.state?.compactEdit as { added: number; removed: number } | undefined;
				if (!prev || prev.added !== added || prev.removed !== removed) {
					(context.state ??= {}).compactEdit = { added, removed };
					context.invalidate();
				}
			}
			return emptyText();
		},
	},

	bash: {
		renderCall(args: CallArgs, theme: CallTheme, context: CallContext) {
			const command = str(args?.command) ?? "";
			const firstLine = command.split("\n").find((l) => l.trim())?.trim() ?? "...";
			const timeout = typeof args?.timeout === "number" ? ` (timeout ${args.timeout}s)` : "";
			return titleLine(theme, "$", `${truncateTail(firstLine, MAX_COMMAND_CHARS)}${timeout}`);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return emptyText();
			if (context.isError) return errorLine(result, theme, "Command failed");
			const parts: string[] = [];
			if (context.durationMs !== undefined) parts.push(`Took ${formatDuration(context.durationMs)}`);
			const lines = countLines(resultText(result).trim());
			if (lines > 0) parts.push(plural(lines, "line", "lines"));
			if (isTruncated(detailsOf(result))) parts.push("truncated");
			return parts.length > 0 ? new Text(theme.fg("muted", parts.join(" · ")), 0, 0) : emptyText();
		},
	},

	grep: {
		renderCall(args: CallArgs, theme: CallTheme, context: CallContext) {
			const pattern = str(args?.pattern) ?? "";
			const path = args?.path ? displayPath(args.path, context.cwd) : ".";
			const glob = str(args?.glob);
			return titleLine(theme, "grep", `/${pattern}/ in ${path}${glob ? ` (${glob})` : ""}`);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return emptyText();
			if (context.isError) return errorLine(result, theme);
			const n = countLines(resultText(result).trim());
			const suffix = isTruncated(detailsOf(result)) ? " · truncated" : "";
			return new Text(theme.fg("muted", `${plural(n, "match", "matches")}${suffix}`), 0, 0);
		},
	},

	find: {
		renderCall(args: CallArgs, theme: CallTheme, context: CallContext) {
			const pattern = str(args?.pattern) ?? "";
			const path = args?.path ? displayPath(args.path, context.cwd) : ".";
			return titleLine(theme, "find", `${pattern} in ${path}`);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return emptyText();
			if (context.isError) return errorLine(result, theme);
			const n = countLines(resultText(result).trim());
			const suffix = isTruncated(detailsOf(result)) ? " · truncated" : "";
			return new Text(theme.fg("muted", `${plural(n, "result", "results")}${suffix}`), 0, 0);
		},
	},

	ls: {
		renderCall(args: CallArgs, theme: CallTheme, context: CallContext) {
			const path = displayPath(args?.path ?? ".", context.cwd);
			const limit = typeof args?.limit === "number" ? ` (limit ${args.limit})` : "";
			return titleLine(theme, "ls", `${path}${limit}`);
		},
		renderResult(result, options, theme, context) {
			if (options.isPartial) return emptyText();
			if (context.isError) return errorLine(result, theme);
			const n = countLines(resultText(result).trim());
			const suffix = isTruncated(detailsOf(result)) ? " · truncated" : "";
			return new Text(theme.fg("muted", `${plural(n, "entry", "entries")}${suffix}`), 0, 0);
		},
	},
};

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
		if (!style) return builtin;
		if (!builtin) return style;
		return {
			...builtin,
			renderCall: (args, theme, context) =>
				context.expanded && builtin.renderCall ? builtin.renderCall(args, theme, context) : style.renderCall(args, theme, context),
			renderResult: (result, options, theme, context) =>
				options.expanded && builtin.renderResult
					? builtin.renderResult(result, options, theme, context)
					: style.renderResult(result, options, theme, context),
		};
	});
}
