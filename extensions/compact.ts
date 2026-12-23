/**
 * Compact rendering for the built-in tools.
 *
 * The built-in renderers stay verbose even when collapsed (Ctrl+O off):
 * `write` prints the first lines of the content, `edit` prints the full diff
 * preview, `bash` prints the last output lines plus a timer line, and
 * `grep`/`find`/`ls` print up to 20 result lines. This extension uses
 * `pi.registerToolRenderer()` to replace only the collapsed presentation of
 * `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls` with a single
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
 * `registerToolRenderer` only exists on newer pi versions; on older ones this
 * extension silently does nothing and the built-in rendering is used as-is.
 */

import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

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

export default function compactExtension(pi: ExtensionAPI) {
	// Older pi versions have no registerToolRenderer; stay out of the way there.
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
