/**
 * Loop / scheduled prompts - Claude Code `/loop` + CronCreate/CronList/CronDelete parity.
 *
 * Session-scoped scheduled tasks that re-run a prompt while pi stays open and idle,
 * mirroring Claude Code's scheduled tasks:
 * - `/loop [--fresh] [interval] [prompt]`: fixed interval, self-paced (model-chosen delay via
 *   ScheduleWakeup), or the maintenance prompt (built-in or loop.md) when no prompt is given.
 *   `--fresh` trims the LLM payload for every iteration back to its loop prompt via the
 *   `context` hook (UI/session history is still kept, auto-compaction is suppressed).
 * - `CronCreate(cron, prompt, recurring)`, `CronList()`, `CronDelete(id)`: 5-field cron
 *   in local time, 8-char ids, max 50 tasks, 7-day expiry, one-shot tasks self-delete.
 * - `ScheduleWakeup(delaySeconds, reason, prompt, noop, stop)`: backs self-paced loops;
 *   delay clamped to 60-3600s, `stop: true` cancels pending wakeups.
 * - Fires only while idle; missed fires collapse to a single fire when idle (no catch-up).
 *
 * Timing deviation from a literal port, deliberate: pure-step intervals (what `/loop 5m`
 * becomes) are anchored relative to creation (`anchor + k*interval`, drift-corrected)
 * instead of aligning to wall-clock cron boundaries. Calendar cron expressions keep
 * wall-clock semantics with Claude's jitter. The 5-minute step fires 15s early per slot
 * (previous run + 4m45s), matching Claude's prompt-cache keepalive.
 *
 * Toolset switch: the Cron* / ScheduleWakeup tools are off by default
 * (`defaultActive: false`, not listed in agents.json). `/loop on|off` toggles them
 * and persists immediately to `~/.pi/agent/loop.json` (`{ "enabled": boolean }`),
 * web.ts-style; while off, tasks are kept but paused and every tool refuses if
 * force-activated. `/loop on` and `/loop off` are reserved words.
 *
 * Hard disable: `PI_DISABLE_CRON=1` in the environment (Claude's CLAUDE_CODE_DISABLE_CRON
 * analog) wins over the switch. While set, /loop / CronCreate / ScheduleWakeup refuse
 * and tasks stop firing, but CronList / CronDelete stay available when the switch is on.
 *
 * Persistence: task snapshots are appended to the session (`appendEntry("loop-tasks")`)
 * and restored on resume/reload. Expired tasks, past one-shots, and dynamic wakeups are
 * dropped on restore (re-run `/loop` to restart a self-paced loop, as in Claude).
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText, type Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const MAX_TASKS = 50;
const EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const TICK_MS = 1000;
const SENTINEL = "<<autonomous-loop-dynamic>>";
const FIVE_MIN_MS = 5 * 60 * 1000;
const TOOL_NAMES = ["CronCreate", "CronList", "CronDelete", "ScheduleWakeup"] as const;
const READ_TOOLS = ["CronList", "CronDelete"] as const;

const BUILTIN_MAINTENANCE_PROMPT = [
	"Continue any unfinished work from the conversation.",
	"Then tend to the current branch's pull request: address review comments, fix failing CI runs, and resolve merge conflicts.",
	"If nothing is pending, run a small cleanup pass (e.g. look for a bug or a simplification). If everything is green and quiet, say so in one line.",
].join(" ");

// Fresh loops have no prior conversation, so drop the continuation clause.
const BUILTIN_FRESH_MAINTENANCE_PROMPT = [
	"Tend to the current branch's pull request: address review comments, fix failing CI runs, and resolve merge conflicts.",
	"If nothing is pending, run a small cleanup pass (e.g. look for a bug or a simplification). If everything is green and quiet, say so in one line.",
].join(" ");

function cronDisabled(): boolean {
	const v = process.env.PI_DISABLE_CRON;
	return v === "1" || v === "true";
}

// ---------------------------------------------------------------------------
// Cron parsing / next-match (hand-rolled; standard 5-field syntax only)
// ---------------------------------------------------------------------------

interface CronSpec {
	fields: string[]; // raw field strings
	minutes: number[];
	hours: number[];
	dom: Set<number>;
	months: Set<number>;
	dow: Set<number>;
	domRestricted: boolean;
	dowRestricted: boolean;
}

function parseCronField(text: string, min: number, max: number, dowNormalize = false): Set<number> {
	const values = new Set<number>();
	for (const part of text.split(",")) {
		if (!part) throw new Error(`invalid cron field "${text}"`);
		const [rangePart, stepPart] = part.split("/");
		let lo: number;
		let hi: number;
		if (rangePart === "*") {
			lo = min;
			hi = max;
		} else if (rangePart.includes("-")) {
			const [a, b] = rangePart.split("-");
			lo = Number(a);
			hi = Number(b);
			if (!Number.isInteger(lo) || !Number.isInteger(hi)) throw new Error(`invalid cron range "${part}"`);
		} else {
			lo = Number(rangePart);
			hi = stepPart === undefined ? lo : max;
			if (!Number.isInteger(lo)) throw new Error(`invalid cron value "${part}"`);
		}
		const step = stepPart === undefined ? 1 : Number(stepPart);
		if (!Number.isInteger(step) || step < 1) throw new Error(`invalid cron step "${part}"`);
		if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range "${part}" (allowed ${min}-${max})`);
		for (let v = lo; v <= hi; v += step) values.add(dowNormalize && v === 7 ? 0 : v);
	}
	return values;
}

function parseCron(expr: string): CronSpec {
	const fields = expr.trim().split(/\s+/);
	if (fields.length !== 5) throw new Error(`cron expression must have 5 fields ("minute hour day-of-month month day-of-week"), got ${fields.length}`);
	for (const f of fields) {
		if (!/^[\d*,/-]+$/.test(f)) throw new Error(`unsupported cron field "${f}" (names, L, W, ? are not supported)`);
	}
	const minutes = [...parseCronField(fields[0], 0, 59)].sort((a, b) => a - b);
	const hours = [...parseCronField(fields[1], 0, 23)].sort((a, b) => a - b);
	const dom = parseCronField(fields[2], 1, 31);
	const months = parseCronField(fields[3], 1, 12);
	const dow = parseCronField(fields[4], 0, 7, true);
	return {
		fields,
		minutes,
		hours,
		dom,
		months,
		dow,
		domRestricted: fields[2] !== "*",
		dowRestricted: fields[4] !== "*",
	};
}

function dayMatches(spec: CronSpec, y: number, m: number, d: number): boolean {
	if (!spec.months.has(m + 1)) return false;
	const domOk = spec.dom.has(d);
	const dowOk = spec.dow.has(new Date(y, m, d).getDay());
	if (spec.domRestricted && spec.dowRestricted) return domOk || dowOk;
	if (spec.domRestricted) return domOk;
	if (spec.dowRestricted) return dowOk;
	return true;
}

/** Next wall-clock match strictly after `fromMs`, or null within ~4 years. */
function nextCronMatch(spec: CronSpec, fromMs: number): number | null {
	const from = new Date(fromMs);
	const startMinute = new Date(from.getFullYear(), from.getMonth(), from.getDate(), from.getHours(), from.getMinutes() + 1);
	for (let offset = 0; offset <= 366 * 4 + 2; offset++) {
		const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset);
		if (!dayMatches(spec, day.getFullYear(), day.getMonth(), day.getDate())) continue;
		for (const h of spec.hours) {
			for (const mi of spec.minutes) {
				const cand = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, mi).getTime();
				if (cand >= startMinute.getTime()) return cand;
			}
		}
	}
	return null;
}

function hashString(s: string): number {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

/** Claude jitter: recurring run late by a fixed per-gap amount, 0 up to half the gap (max 30m). */
function cronJitterMs(taskId: string, spec: CronSpec, slotMs: number): number {
	const next = nextCronMatch(spec, slotMs);
	if (next === null) return 0;
	const gapMinutes = Math.round((next - slotMs) / 60000);
	const maxDelay = Math.min(Math.floor(gapMinutes / 2), 30);
	if (maxDelay <= 0) return 0;
	return (hashString(`${taskId}:${gapMinutes}`) % (maxDelay + 1)) * 60000;
}

/** Pure-step patterns anchored relative to creation instead of the wall clock. */
function stepPeriodMs(spec: CronSpec): number | null {
	const [mi, h, dom, mon, dow] = spec.fields;
	const stepOf = (t: string): number | null => {
		const m = /^\*\/(\d+)$/.exec(t);
		return m ? Number(m[1]) : null;
	};
	const restStar = dom === "*" && mon === "*" && dow === "*";
	const minStep = stepOf(mi);
	if (minStep !== null && h === "*" && restStar) return minStep * 60000;
	const hourStep = stepOf(h);
	if (mi === "0" && hourStep !== null && restStar) return hourStep * 3600000;
	const domStep = stepOf(dom);
	if (mi === "0" && h === "0" && domStep !== null && mon === "*" && dow === "*") return domStep * 86400000;
	return null;
}

// ---------------------------------------------------------------------------
// Interval parsing: [Ns|Nm|Nh|Nd] -> clean cron step (period + display expr)
// ---------------------------------------------------------------------------

interface IntervalSpec {
	periodMs: number;
	displayCron: string;
	roundedFrom?: string; // e.g. "7m" when the requested interval was rounded
}

const UNIT_SECONDS: Record<string, number> = {
	s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
	m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
	h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
	d: 86400, day: 86400, days: 86400,
};

function fmtDur(ms: number): string {
	if (ms % 86400000 === 0) return `${ms / 86400000}d`;
	if (ms % 3600000 === 0) return `${ms / 3600000}h`;
	if (ms % 60000 === 0) return `${ms / 60000}m`;
	return `${Math.round(ms / 1000)}s`;
}

function nearestClean(target: number, options: number[]): number {
	let best = options[0];
	for (const o of options) {
		if (Math.abs(o - target) < Math.abs(best - target)) best = o;
	}
	return best;
}

function intervalToSpec(totalSeconds: number): IntervalSpec {
	const totalMinutes = Math.ceil(totalSeconds / 60);
	if (totalMinutes >= 1440 && totalMinutes % 1440 === 0) {
		const days = totalMinutes / 1440;
		return {
			periodMs: days * 86400000,
			displayCron: days === 1 ? "0 0 * * *" : `0 0 */${days} * *`,
		};
	}
	if (totalMinutes >= 60) {
		const hoursFloat = totalMinutes / 60;
		const clean = [1, 2, 3, 4, 6, 8, 12, 24];
		const h = Number.isInteger(hoursFloat) && 24 % hoursFloat === 0 ? hoursFloat : nearestClean(hoursFloat, clean);
		return {
			periodMs: h * 3600000,
			displayCron: h === 1 ? "0 * * * *" : `0 */${h} * * *`,
			roundedFrom: h * 60 === totalMinutes ? undefined : fmtDur(totalMinutes * 60000),
		};
	}
	const clean = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
	const n = 60 % totalMinutes === 0 ? totalMinutes : nearestClean(totalMinutes, clean);
	return {
		periodMs: n * 60000,
		displayCron: `*/${n} * * * *`,
		roundedFrom: n === totalMinutes ? undefined : fmtDur(totalMinutes * 60000),
	};
}

type LoopInvocation =
	| { mode: "fixed"; interval: IntervalSpec; prompt: string; fresh: boolean }
	| { mode: "dynamic"; prompt: string; fresh: boolean }
	| { mode: "maintenance-fixed"; interval: IntervalSpec; fresh: boolean }
	| { mode: "maintenance-dynamic"; fresh: boolean };

function parseLoopArgs(raw: string): LoopInvocation {
	let input = raw.trim();
	let fresh = false;
	if (/(^|\s)--fresh(?=\s|$)/.test(input)) {
		fresh = true;
		input = input.replace(/(^|\s)--fresh(?=\s|$)/g, " ").replace(/\s+/g, " ").trim();
	}
	if (!input) return { mode: "maintenance-dynamic", fresh };

	const leading = /^(\d+)([smhd])(?:\s+([\s\S]+))?$/.exec(input);
	if (leading) {
		const interval = intervalToSpec(Number(leading[1]) * UNIT_SECONDS[leading[2]]);
		const prompt = (leading[3] ?? "").trim();
		return prompt ? { mode: "fixed", interval, prompt, fresh } : { mode: "maintenance-fixed", interval, fresh };
	}

	const trailing = /^([\s\S]+?)\s+every\s+(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[smhd])\s*$/i.exec(input);
	if (trailing) {
		const unit = trailing[3].toLowerCase();
		const interval = intervalToSpec(Number(trailing[2]) * (UNIT_SECONDS[unit] ?? UNIT_SECONDS[unit[0]]));
		return { mode: "fixed", interval, prompt: trailing[1].trim(), fresh };
	}

	return { mode: "dynamic", prompt: input, fresh };
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

type TaskKind = "cron" | "interval" | "oneshot";

interface LoopTask {
	id: string;
	kind: TaskKind;
	cron?: string;
	prompt: string;
	recurring: boolean;
	dynamic: boolean;
	createdAt: number;
	expiresAt: number;
	nextFireAt: number;
	anchorMs?: number;
	periodMs?: number;
	lastSlotAt?: number;
	reason?: string;
	noop?: boolean;
	fresh?: boolean;
}

function newId(): string {
	return randomBytes(4).toString("hex");
}

function slotAdjusted(anchorMs: number, periodMs: number, k: number): number {
	return anchorMs + k * periodMs - (periodMs === FIVE_MIN_MS ? 15000 : 0);
}

function nextIntervalSlot(anchorMs: number, periodMs: number, fromMs: number): number {
	const base = anchorMs - (periodMs === FIVE_MIN_MS ? 15000 : 0);
	const k = Math.max(1, Math.floor((fromMs - base) / periodMs) + 1);
	return slotAdjusted(anchorMs, periodMs, k);
}

function fmtTime(ms: number): string {
	const d = new Date(ms);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function trunc(text: string, max: number): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text?: string } => Boolean(part) && typeof part === "object" && (part as { type?: string }).type === "text")
		.map((part) => part.text ?? "")
		.join("");
}

// State for the loop turn currently being sent. While a fresh run is active,
// the `context` hook trims the LLM payload back to its loop prompt; the
// session transcript and UI keep the full history.
interface FreshRun {
	expectedPrompt: string;
	/** Actual (post-expansion) prompt; set once before_agent_start confirms this run. */
	prompt?: string;
	createdAt: number;
	taskId?: string;
}

export default function loopExtension(pi: ExtensionAPI) {
	const tasks = new Map<string, LoopTask>();
	let ctxRef: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let loopEnabled = false;
	let freshRun: FreshRun | null = null;

	function sendLoopPrompt(promptText: string, fresh: boolean, taskId?: string): void {
		freshRun = fresh ? { expectedPrompt: promptText, createdAt: Date.now(), taskId } : null;
		try {
			pi.sendUserMessage(promptText, { expandPromptTemplates: true });
		} catch (err) {
			freshRun = null;
			throw err;
		}
	}

	function loopConfigPath(): string {
		return join(getAgentDir(), "loop.json");
	}

	function loadLoopConfig(): { enabled: boolean; parseError: string | null } {
		const path = loopConfigPath();
		if (!existsSync(path)) return { enabled: false, parseError: null };
		try {
			const raw = JSON.parse(readFileSync(path, "utf-8")) as { enabled?: unknown };
			return { enabled: raw.enabled === true, parseError: null };
		} catch (err) {
			return { enabled: false, parseError: String(err) };
		}
	}

	function saveLoopConfig(): void {
		const path = loopConfigPath();
		mkdirSync(getAgentDir(), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ enabled: loopEnabled }, null, 2)}\n`, { mode: 0o600 });
		try {
			chmodSync(path, 0o600);
		} catch {
			// Best effort: writeFile mode already applied 0600 on creation.
		}
	}

	function applyState(): void {
		const desired: string[] = !loopEnabled ? [] : cronDisabled() ? [...READ_TOOLS] : [...TOOL_NAMES];
		const active = pi.getActiveTools().filter((t) => !(TOOL_NAMES as readonly string[]).includes(t));
		pi.setActiveTools([...new Set([...active, ...desired])]);
	}

	function resolveMaintenancePrompt(fresh = false): string {
		const cwd = ctxRef?.cwd ?? process.cwd();
		const candidates = [join(cwd, ".pi", "loop.md"), join(getAgentDir(), "loop.md")];
		for (const path of candidates) {
			if (existsSync(path)) {
				try {
					return Buffer.from(readFileSync(path, "utf-8")).subarray(0, 25000).toString("utf-8");
				} catch {
					// fall through to the next candidate / builtin
				}
			}
		}
		return fresh ? BUILTIN_FRESH_MAINTENANCE_PROMPT : BUILTIN_MAINTENANCE_PROMPT;
	}

	function resolveFirePrompt(task: LoopTask): string {
		return task.prompt === SENTINEL ? resolveMaintenancePrompt(task.fresh === true) : task.prompt;
	}

	function persist(): void {
		pi.appendEntry("loop-tasks", { version: 1, tasks: [...tasks.values()] });
	}

	// The above-editor slot is loop's alone: one summary line while the toolset is
	// on and tasks exist, otherwise empty (plan-todos lives below the editor).
	function updateStatus(ctx?: ExtensionContext): void {
		const c = ctx ?? ctxRef;
		if (!c?.hasUI) return;
		if (!loopEnabled || cronDisabled() || tasks.size === 0) {
			c.ui.setWidget("loop", undefined);
			return;
		}
		const next = [...tasks.values()].sort((a, b) => a.nextFireAt - b.nextFireAt)[0];
		c.ui.setWidget("loop", [`loop: ${tasks.size} task(s) · next ${fmtTime(next.nextFireAt)} (${next.id})`], { placement: "aboveEditor" });
	}

	function computeCronNext(task: LoopTask, spec: CronSpec, fromMs: number): number | null {
		const slot = nextCronMatch(spec, fromMs);
		if (slot === null) return null;
		task.lastSlotAt = slot;
		return task.recurring ? slot + cronJitterMs(task.id, spec, slot) : slot;
	}

	function rescheduleAfterFire(task: LoopTask, now: number): void {
		if (!task.recurring || now > task.expiresAt) {
			tasks.delete(task.id);
			return;
		}
		if (task.kind === "interval" && task.anchorMs !== undefined && task.periodMs !== undefined) {
			task.nextFireAt = nextIntervalSlot(task.anchorMs, task.periodMs, now);
			return;
		}
		if (task.kind === "cron" && task.cron) {
			try {
				const spec = parseCron(task.cron);
				const next = computeCronNext(task, spec, task.lastSlotAt ?? now);
				if (next === null || next <= now) {
					const retry = computeCronNext(task, spec, now);
					if (retry === null) {
						tasks.delete(task.id);
						return;
					}
					task.nextFireAt = retry;
					return;
				}
				task.nextFireAt = next;
				return;
			} catch {
				tasks.delete(task.id);
				return;
			}
		}
		tasks.delete(task.id);
	}

	function flushDue(): void {
		if (!loopEnabled || cronDisabled() || !ctxRef?.isIdle()) return;
		const now = Date.now();
		const due = [...tasks.values()].filter((t) => t.nextFireAt <= now).sort((a, b) => a.nextFireAt - b.nextFireAt);
		for (const task of due) {
			if (!ctxRef.isIdle()) return;
			// Fire one per flush; the turn start flips isIdle and agent_settled re-flushes the rest.
			try {
				sendLoopPrompt(resolveFirePrompt(task), task.fresh === true, task.id);
			} catch {
				return; // still streaming despite isIdle; retry next tick
			}
			rescheduleAfterFire(task, Date.now());
			persist();
			updateStatus();
			return;
		}
	}

	function tick(): void {
		try {
			flushDue();
		} catch {
			// A failed flush retries on the next tick rather than spamming notifications.
		}
	}

	function restore(ctx: ExtensionContext, reason: string): void {
		tasks.clear();
		if (reason === "new") return;
		let snapshot: LoopTask[] | undefined;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === "loop-tasks") {
				const data = entry.data as { tasks?: LoopTask[] } | undefined;
				if (Array.isArray(data?.tasks)) snapshot = data.tasks;
			}
		}
		if (!snapshot) return;
		const now = Date.now();
		for (const raw of snapshot) {
			if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.prompt !== "string") continue;
			if (raw.dynamic) continue; // self-paced wakeups are not restored (Claude parity)
			if (now > raw.expiresAt) continue;
			if (!raw.recurring && raw.nextFireAt <= now) continue;
			const task: LoopTask = { ...raw };
			if (task.kind === "interval" && task.anchorMs !== undefined && task.periodMs !== undefined) {
				task.nextFireAt = nextIntervalSlot(task.anchorMs, task.periodMs, now);
			} else if (task.kind === "cron" && task.cron && task.recurring) {
				try {
					const next = computeCronNext(task, parseCron(task.cron), now);
					if (next === null) continue;
					task.nextFireAt = next;
				} catch {
					continue;
				}
			}
			tasks.set(task.id, task);
		}
	}

	function errorResult(message: string) {
		return { content: [{ type: "text" as const, text: message }], details: { error: message } };
	}

	const disabledMsg = "Error: cron scheduling is disabled (PI_DISABLE_CRON=1). CronCreate, ScheduleWakeup, and /loop are unavailable; CronList and CronDelete still work.";
	const offMsg = "Error: loop tools are off. Run /loop on to enable the loop toolset.";

	function capError(): string | null {
		return tasks.size >= MAX_TASKS ? `Error: session already holds the maximum of ${MAX_TASKS} scheduled tasks. Cancel one with CronDelete first.` : null;
	}

	function makeTask(partial: Partial<LoopTask> & { prompt: string }): LoopTask {
		const now = Date.now();
		return {
			id: newId(),
			kind: "oneshot",
			recurring: false,
			dynamic: false,
			createdAt: now,
			expiresAt: now + EXPIRY_MS,
			nextFireAt: now,
			...partial,
		};
	}

	function addTask(task: LoopTask): void {
		tasks.set(task.id, task);
		persist();
		updateStatus();
	}

	// Shared execute prelude: scheduling tools also refuse under PI_DISABLE_CRON; read tools stay available there.
	function guardTools(ctx: ExtensionContext, scheduling: boolean) {
		ctxRef = ctx;
		if (scheduling && cronDisabled()) return errorResult(disabledMsg);
		if (!loopEnabled) return errorResult(offMsg);
		return null;
	}

	type RenderResultFn = NonNullable<ToolDefinition["renderResult"]>;
	type RenderCallFn = NonNullable<ToolDefinition["renderCall"]>;
	type RenderContext = Parameters<RenderResultFn>[3];
	type CallContext = Parameters<RenderCallFn>[2];

	type CollapsedSummary = { text: string; tone: "muted" | "warning" };

	interface LoopRenderState {
		collapsedSummary?: CollapsedSummary;
	}

	function oneLineText(text: string): Component {
		return text ? new TruncatedText(text, 0, 0) : new Text("", 0, 0);
	}

	function firstLine(text: string): string {
		return text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
	}

	function setCollapsedSummary(context: RenderContext, summary: CollapsedSummary | undefined): void {
		const state = context.state as LoopRenderState | undefined;
		const prev = state?.collapsedSummary;
		if (prev?.text === summary?.text && prev?.tone === summary?.tone) return;
		const target = (context.state ??= {}) as LoopRenderState;
		if (summary) target.collapsedSummary = summary;
		else delete target.collapsedSummary;
		context.invalidate();
	}

	function simpleRenderResult(
		result: Parameters<RenderResultFn>[0],
		options: Parameters<RenderResultFn>[1],
		theme: Parameters<RenderResultFn>[2],
		context: RenderContext,
		colorErrors = true,
	): Component {
		const details = result.details as { error?: string } | undefined;
		const text = result.content[0];
		const body = text?.type === "text" ? text.text : "";
		if (options.expanded) {
			if (colorErrors && details?.error) return new Text(theme.fg("warning", body), 0, 0);
			return new Text(body, 0, 0);
		}
		if (options.isPartial || context.isError) {
			setCollapsedSummary(context, undefined);
			return new Text("", 0, 0);
		}
		const line = firstLine(body || details?.error || "");
		const isError = Boolean(details?.error);
		const summary = line
			? { text: line, tone: isError && colorErrors ? ("warning" as const) : ("muted" as const) }
			: undefined;
		setCollapsedSummary(context, summary);
		return new Text("", 0, 0);
	}

	function toolCallRender(
		name: string,
		mutedText: string,
		theme: Parameters<RenderCallFn>[1],
		context?: CallContext,
	): Component {
		const title = theme.fg("toolTitle", theme.bold(name));
		let text = mutedText ? title + theme.fg("muted", mutedText) : title;
		const summary = context?.expanded
			? undefined
			: (context?.state as LoopRenderState | undefined)?.collapsedSummary;
		if (summary) {
			text += ` ${theme.fg("dim", "·")} ${theme.fg(summary.tone, summary.text)}`;
		}
		return oneLineText(text);
	}

	// --- CronCreate ---------------------------------------------------------

	const CronCreateParams = Type.Object({
		cron: Type.String({ description: "5-field cron expression (minute hour day-of-month month day-of-week), local time. Supports *, values, */step, ranges, lists. No names/L/W/?." }),
		prompt: Type.String({ description: "Prompt to run each time the task fires (between turns, only while idle)." }),
		recurring: Type.Optional(Type.Boolean({ description: "True (default): repeat until cancelled or 7-day expiry. False: fire once at the next matching time, then self-delete." })),
	});

	pi.registerTool({
		name: "CronCreate",
		label: "Cron Create",
		description:
			"Schedule a prompt to run on a cron schedule in this session. The task fires only while the agent is idle; missed fires collapse to one (no catch-up). Pure step expressions (*/5 * * * *, 0 */2 * * *, 0 0 */3 * *) are anchored relative to creation time; other expressions use wall-clock time with a fixed jitter offset. Recurring tasks auto-expire after 7 days. Max 50 tasks per session. Cancel with CronDelete(id).",
		promptGuidelines: [
			"Use CronCreate for one-time reminders (recurring: false with a pinned minute/hour cron) and recurring prompts.",
			"For relative intervals like 'every 5 minutes', use a step cron such as */5 * * * *; it is anchored to creation time, not the wall clock.",
		],
		parameters: CronCreateParams,
		annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },

		defaultActive: false,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const blocked = guardTools(ctx, true);
			if (blocked) return blocked;
			const cap = capError();
			if (cap) return errorResult(cap);
			const prompt = params.prompt.trim();
			if (!prompt) return errorResult("Error: prompt must not be empty.");
			const recurring = params.recurring ?? true;

			let spec: CronSpec;
			try {
				spec = parseCron(params.cron);
			} catch (err) {
				return errorResult(`Error: ${err instanceof Error ? err.message : String(err)}`);
			}

			const task = makeTask({ prompt, recurring, cron: params.cron.trim() });
			const period = recurring ? stepPeriodMs(spec) : null;
			if (period !== null) {
				task.kind = "interval";
				task.anchorMs = task.createdAt;
				task.periodMs = period;
				task.nextFireAt = nextIntervalSlot(task.anchorMs, period, task.createdAt);
			} else {
				task.kind = recurring ? "cron" : "oneshot";
				const slot = nextCronMatch(spec, task.createdAt);
				if (slot === null) return errorResult(`Error: cron expression "${params.cron}" has no matching time within 4 years.`);
				task.lastSlotAt = slot;
				if (recurring) {
					task.nextFireAt = slot + cronJitterMs(task.id, spec, slot);
				} else {
					// One-shot at :00/:30 runs up to 90s early (Claude parity).
					const d = new Date(slot);
					const early = d.getMinutes() % 30 === 0 ? (hashString(task.id) % 90) * 1000 : 0;
					task.nextFireAt = Math.max(slot - early, Date.now() + 1000);
				}
			}
			addTask(task);

			const text = recurring
				? `Scheduled ${task.id} (${task.cron}) — next run ${fmtTime(task.nextFireAt)}. Recurring tasks auto-expire after 7 days; cancel sooner with CronDelete("${task.id}").`
				: `Scheduled one-time task ${task.id} (${task.cron}) — fires ${fmtTime(task.nextFireAt)}.`;
			return { content: [{ type: "text" as const, text }], details: { id: task.id, cron: task.cron, prompt, recurring, kind: task.kind, nextFireAt: task.nextFireAt } };
		},

		renderCall(args, theme, context) {
			const cron = typeof args.cron === "string" ? args.cron : "";
			const prompt = typeof args.prompt === "string" ? args.prompt : "";
			return toolCallRender("CronCreate ", `${cron} · ${trunc(prompt, 60)}`, theme, context);
		},
		renderResult: (result, options, theme, context) => simpleRenderResult(result, options, theme, context),
	});

	function sortedTasks(): LoopTask[] {
		return [...tasks.values()].sort((a, b) => a.nextFireAt - b.nextFireAt);
	}

	function formatTaskList(): string {
		const list = sortedTasks();
		if (list.length === 0) return "No scheduled tasks.";
		return list
			.map((t) => {
				const schedule = t.kind === "interval" ? `${t.cron ?? ""} (every ${t.periodMs ? fmtDur(t.periodMs) : "?"})` : (t.cron ?? "wakeup");
				const promptText = t.prompt === SENTINEL ? "(maintenance prompt)" : trunc(t.prompt, 80);
				const suffix = `${t.recurring ? "" : " [one-time]"}${t.fresh ? " [fresh]" : ""}`;
				return `${t.id}  ${schedule}  next: ${fmtTime(t.nextFireAt)}${suffix}  ${promptText}`;
			})
			.join("\n");
	}

	function cancelTask(id: string): boolean {
		if (!tasks.delete(id)) return false;
		persist();
		updateStatus();
		return true;
	}

	// --- CronList -----------------------------------------------------------

	pi.registerTool({
		name: "CronList",
		label: "Cron List",
		description: "List all scheduled tasks in this session with ids, schedules, next run times, and prompts. Works even when cron scheduling is disabled (PI_DISABLE_CRON=1).",
		parameters: Type.Object({}),
		annotations: { readOnlyHint: true, idempotentHint: true },
		defaultActive: false,

		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const blocked = guardTools(ctx, false);
			if (blocked) return blocked;
			const list = sortedTasks();
			const text = formatTaskList();
			return {
				content: [{ type: "text" as const, text }],
				details: { tasks: list.map((t) => ({ id: t.id, kind: t.kind, cron: t.cron, prompt: t.prompt, recurring: t.recurring, dynamic: t.dynamic, fresh: t.fresh === true, nextFireAt: t.nextFireAt })) },
			};
		},

		renderCall: (_args, theme, context) => toolCallRender("CronList", "", theme, context),
		// CronList historically does not warning-color errors; keep that.
		renderResult: (result, options, theme, context) => simpleRenderResult(result, options, theme, context, false),
	});

	// --- CronDelete ---------------------------------------------------------

	pi.registerTool({
		name: "CronDelete",
		label: "Cron Delete",
		description: "Cancel a scheduled task by its 8-character id (from CronCreate or CronList). There is no update operation; delete and recreate to change a task.",
		parameters: Type.Object({
			id: Type.String({ description: "The 8-character task id returned by CronCreate / CronList." }),
		}),
		annotations: { destructiveHint: true, idempotentHint: true },
		defaultActive: false,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const blocked = guardTools(ctx, false);
			if (blocked) return blocked;
			if (!cancelTask(params.id)) {
				return errorResult(`Error: no scheduled task with id "${params.id}". Use CronList to see active tasks.`);
			}
			const text = `Cancelled task ${params.id}.`;
			return { content: [{ type: "text" as const, text }], details: { id: params.id, cancelled: true } };
		},

		renderCall(args, theme, context) {
			const id = typeof args.id === "string" ? args.id : "";
			return toolCallRender("CronDelete ", id, theme, context);
		},
		renderResult: (result, options, theme, context) => simpleRenderResult(result, options, theme, context),
	});

	// --- ScheduleWakeup -----------------------------------------------------

	pi.registerTool({
		name: "ScheduleWakeup",
		label: "Schedule Wakeup",
		description:
			"Schedules the next iteration of a self-paced /loop. Call at the end of each loop iteration with a delay of 60-3600 seconds (clamped), a one-sentence reason shown to the user, and the same /loop prompt verbatim so the next firing repeats the task. For the autonomous maintenance loop (bare /loop), pass the literal sentinel <<autonomous-loop-dynamic>> as prompt. To end the loop, call with stop: true and omit all other fields; pending wakeups are cancelled immediately. Fixed-interval loops do not use this tool.",
		promptGuidelines: [
			"End every self-paced /loop iteration by calling ScheduleWakeup (or stop: true when done), and print its reason in your reply.",
		],
		parameters: Type.Object({
			delaySeconds: Type.Optional(Type.Integer({ description: "Seconds from now to wake up. Clamped to [60, 3600]. Required unless stop is true." })),
			reason: Type.Optional(Type.String({ description: "One short sentence explaining the chosen delay; shown to the user. Required unless stop is true." })),
			prompt: Type.Optional(Type.String({ description: "The /loop prompt to fire on wake-up, passed verbatim each iteration. For the autonomous maintenance loop, pass <<autonomous-loop-dynamic>>. Required unless stop is true." })),
			noop: Type.Optional(Type.Boolean({ description: "True = nothing changed (you checked and there is nothing to report). Required unless stop is true." })),
			stop: Type.Optional(Type.Boolean({ description: "Set to true to end the self-paced loop immediately; all other fields are ignored." })),
		}),
		annotations: { readOnlyHint: false, idempotentHint: false },
		defaultActive: false,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const blocked = guardTools(ctx, true);
			if (blocked) return blocked;

			if (params.stop === true) {
				let cancelled = 0;
				for (const [id, t] of tasks) {
					if (t.dynamic) {
						tasks.delete(id);
						cancelled++;
					}
				}
				if (cancelled > 0) {
					persist();
					updateStatus(ctx);
				}
				const text = `Stopped the self-paced loop (${cancelled} pending wakeup(s) cancelled).`;
				return { content: [{ type: "text" as const, text }], details: { stopped: true, cancelledWakeups: cancelled } };
			}

			if (!params.prompt?.trim()) return errorResult("Error: `prompt` is required when `stop` is not true.");
			if (params.delaySeconds === undefined) return errorResult("Error: `delaySeconds` is required when `stop` is not true.");
			const cap = capError();
			if (cap) return errorResult(cap);

			const requested = params.delaySeconds;
			const clamped = Math.min(3600, Math.max(60, requested));
			const wasClamped = clamped !== requested;
			const task = makeTask({
				prompt: params.prompt.trim(),
				recurring: false,
				dynamic: true,
				reason: params.reason,
				noop: params.noop,
				fresh: freshRun !== null,
				nextFireAt: Date.now() + clamped * 1000,
			});
			addTask(task);

			const text = `Wakeup scheduled for ${fmtTime(task.nextFireAt)} (in ${clamped}s${wasClamped ? `, clamped from ${requested}s` : ""}). Reason: ${params.reason ?? ""}`.trim();
			return {
				content: [{ type: "text" as const, text }],
				details: { id: task.id, scheduledFor: task.nextFireAt, clampedDelaySeconds: clamped, wasClamped, reason: params.reason, prompt: task.prompt, fresh: task.fresh === true },
			};
		},

		renderCall(args, theme, context) {
			const delay = typeof args.delaySeconds === "number" ? `${args.delaySeconds}s` : "";
			const reason = typeof args.reason === "string" ? args.reason : "";
			return toolCallRender("ScheduleWakeup ", `${delay} · ${trunc(reason, 60)}`, theme, context);
		},
		renderResult: (result, options, theme, context) => simpleRenderResult(result, options, theme, context),
	});

	// --- /loop command ------------------------------------------------------

	pi.registerCommand("loop", {
		description: "Usage: /loop [--fresh] [interval] [prompt]; /loop on|off toggles the toolset.",
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const trimmed = args.trim();

			if (trimmed === "on") {
				if (cronDisabled()) {
					ctx.ui.notify(disabledMsg, "error");
					return;
				}
				loopEnabled = true;
				saveLoopConfig();
				applyState();
				updateStatus(ctx);
				ctx.ui.notify(`Loop tools enabled (${tasks.size} scheduled task(s) in this session).`, "info");
				return;
			}
			if (trimmed === "off") {
				loopEnabled = false;
				saveLoopConfig();
				applyState();
				updateStatus(ctx);
				ctx.ui.notify(`Loop tools off (${tasks.size} task(s) paused).`, "info");
				return;
			}

			if (trimmed === "") {
				const state = cronDisabled() ? "off (PI_DISABLE_CRON=1)" : loopEnabled ? "on" : "off";
				const activeNow = new Set(pi.getActiveTools());
				const activeLoopTools = TOOL_NAMES.filter((t) => activeNow.has(t));
				ctx.ui.notify(
					[
						`Loop tools: ${state}`,
						`Scheduled tasks: ${tasks.size}`,
						`Tools active: ${activeLoopTools.length > 0 ? activeLoopTools.join(", ") : "none"}`,
						"Use /loop [--fresh] [interval] [prompt], /loop on|off to change.",
					].join("\n"),
					"info",
				);
				return;
			}

			if (cronDisabled()) {
				ctx.ui.notify(disabledMsg, "error");
				return;
			}
			if (!loopEnabled) {
				ctx.ui.notify("Loop tools are off — run /loop on.", "info");
				return;
			}

			const invocation = parseLoopArgs(args);

			const runNow = (promptText: string, fresh: boolean) => {
				sendLoopPrompt(promptText, fresh);
			};
			if (invocation.mode === "dynamic") {
				runNow(invocation.prompt, invocation.fresh);
				return;
			}
			if (invocation.mode === "maintenance-dynamic") {
				runNow(resolveMaintenancePrompt(invocation.fresh), invocation.fresh);
				return;
			}

			const cap = capError();
			if (cap) {
				ctx.ui.notify(cap, "error");
				return;
			}
			const prompt = invocation.mode === "fixed" ? invocation.prompt : SENTINEL;
			const task = makeTask({
				prompt,
				recurring: true,
				kind: "interval",
				cron: invocation.interval.displayCron,
				anchorMs: Date.now(),
				periodMs: invocation.interval.periodMs,
				fresh: invocation.fresh,
			});
			task.nextFireAt = nextIntervalSlot(task.anchorMs, task.periodMs, task.createdAt);
			addTask(task);

			const roundedNote = invocation.interval.roundedFrom ? `Rounded ${invocation.interval.roundedFrom} → ${fmtDur(invocation.interval.periodMs)}. ` : "";
			const freshNote = invocation.fresh ? " · fresh" : "";
			ctx.ui.notify(`${roundedNote}Scheduled ${task.id} · every ${fmtDur(invocation.interval.periodMs)}${freshNote} · next ${fmtTime(task.nextFireAt)}`, "info");
			runNow(invocation.mode === "fixed" ? invocation.prompt : resolveMaintenancePrompt(invocation.fresh), invocation.fresh);
		},
	});

	// --- /cronlist & /crondelete commands (usable while tools are off) ------

	pi.registerCommand("cronlist", {
		description: "List scheduled tasks. Usage: /cronlist",
		handler: async (_args, ctx) => {
			ctxRef = ctx;
			ctx.ui.notify(formatTaskList(), "info");
		},
	});

	pi.registerCommand("crondelete", {
		description: "Cancel a scheduled task by id. Usage: /crondelete <id>",
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const id = args.trim();
			if (!id) {
				ctx.ui.notify("Usage: /crondelete <id>", "error");
				return;
			}
			if (!cancelTask(id)) {
				ctx.ui.notify(`Error: no scheduled task with id "${id}".`, "error");
				return;
			}
			ctx.ui.notify(`Cancelled task ${id}.`, "info");
		},
	});

	// --- fresh mode hooks ---------------------------------------------------

	// Confirm which agent start belongs to the pending fresh loop turn and
	// capture its post-expansion prompt text as the context boundary.
	pi.on("before_agent_start", async (event) => {
		const run = freshRun;
		if (!run || run.prompt !== undefined) return;
		const matches =
			event.messageType === "user" &&
			(event.prompt === run.expectedPrompt ||
				event.prompt.includes(run.expectedPrompt) ||
				(run.expectedPrompt.startsWith("/") && Date.now() - run.createdAt < 10_000));
		if (!matches) {
			freshRun = null;
			return;
		}
		run.prompt = event.prompt;
	});

	// Only trim the LLM payload for fresh loop turns; session history/UI keep
	// everything. Slice from the current loop prompt so the turn's own tool
	// calls/results stay valid.
	pi.on("context", async (event) => {
		const run = freshRun;
		if (!run?.prompt) return;
		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role !== "user") continue;
			if (messageText((message as { content?: unknown }).content) !== run.prompt) continue;
			return i === 0 ? undefined : { messages: event.messages.slice(i) };
		}
	});

	// Auto-compaction would send the whole session and defeat fresh mode's cost
	// bound; manual /compact stays available.
	pi.on("session_before_compact", async (event) => {
		if (freshRun && event.reason !== "manual") return { cancel: true };
	});

	// --- lifecycle ----------------------------------------------------------

	pi.on("session_start", async (event, ctx) => {
		ctxRef = ctx;
		freshRun = null;
		const loaded = loadLoopConfig();
		loopEnabled = loaded.enabled;
		if (loaded.parseError) {
			ctx.ui.notify(`Warning: could not parse ${loopConfigPath()} (${loaded.parseError}); loop tools disabled. Fix or delete the file.`, "warning");
		}
		restore(ctx, event.reason);
		applyState();
		if (!timer) timer = setInterval(tick, TICK_MS);
		updateStatus(ctx);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		ctxRef = ctx;
		freshRun = null;
		flushDue();
	});

	pi.on("session_shutdown", async () => {
		freshRun = null;
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
	});
}
