import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

export default function (pi: ExtensionAPI) {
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
}
