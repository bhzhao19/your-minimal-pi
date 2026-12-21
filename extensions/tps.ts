import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

function messageKey(message: unknown): string {
	const id = (message as { id?: unknown }).id;
	return typeof id === "string" && id.length > 0 ? id : "__pending__";
}

export default function (pi: ExtensionAPI) {
	let agentStartMs: number | null = null;
	// Summed model-generation time for the current run: per assistant message,
	// the span from its first to its last streamed update (falling back to
	// message_start -> message_end when no updates were observed). Tool
	// execution happens between messages, so it never enters this total.
	let generationMs = 0;
	const spans = new Map<
		string,
		{ startMs: number; firstUpdateMs?: number; lastUpdateMs?: number; sawThinkingUpdate: boolean }
	>();

	pi.on("agent_start", () => {
		agentStartMs = Date.now();
		generationMs = 0;
		spans.clear();
	});

	pi.on("message_start", (event) => {
		if (!isAssistantMessage(event.message)) return;
		spans.set(messageKey(event.message), { startMs: Date.now(), sawThinkingUpdate: false });
	});

	pi.on("message_update", (event) => {
		if (!isAssistantMessage(event.message)) return;
		const key = messageKey(event.message);
		const now = Date.now();
		const span = spans.get(key) ?? { startMs: now, sawThinkingUpdate: false };
		if (event.assistantMessageEvent?.type.startsWith("thinking")) span.sawThinkingUpdate = true;
		if (span.firstUpdateMs === undefined) span.firstUpdateMs = now;
		span.lastUpdateMs = now;
		spans.set(key, span);
	});

	pi.on("message_end", (event) => {
		if (!isAssistantMessage(event.message)) return;
		const key = messageKey(event.message);
		const span = spans.get(key);
		spans.delete(key);
		if (!span) return;
		const now = Date.now();
		// Thinking counts (tokens and duration) only when it is output: streamed
		// thinking updates, or a thinking block in the final message. A block that
		// arrived without any thinking update means the whole thinking phase fell
		// into the message_start -> firstUpdate gap, so start the span there.
		const thinkingWithoutUpdates = hasThinkingBlock(event.message) && !span.sawThinkingUpdate;
		const decodedMs =
			span.firstUpdateMs !== undefined && span.lastUpdateMs !== undefined
				? thinkingWithoutUpdates
					? span.lastUpdateMs - span.startMs
					: span.lastUpdateMs - span.firstUpdateMs
				: now - span.startMs;
		generationMs += decodedMs > 0 ? decodedMs : now - span.startMs;
	});

	pi.on("agent_end", (event, ctx) => {
		if (!ctx.hasUI) return;
		if (agentStartMs === null) return;

		const elapsedMs = Date.now() - agentStartMs;
		agentStartMs = null;
		const measuredGenerationMs = generationMs;
		generationMs = 0;
		spans.clear();
		if (elapsedMs <= 0) return;

		let input = 0;
		let output = 0;
		let reasoning = 0;
		let reasoningReported = false;
		let cacheRead = 0;
		let cacheWrite = 0;
		let totalTokens = 0;

		for (const message of event.messages) {
			if (!isAssistantMessage(message)) continue;
			input += message.usage.input || 0;
			// usage.output already includes reasoning tokens. When thinking was
			// not output (no thinking block in the message), subtract them so
			// hidden thinking contributes neither tokens nor duration.
			const msgReasoning = typeof message.usage.reasoning === "number" ? message.usage.reasoning : 0;
			if (typeof message.usage.reasoning === "number") reasoningReported = true;
			reasoning += msgReasoning;
			const countedOutput = (message.usage.output || 0) - (hasThinkingBlock(message) ? 0 : msgReasoning);
			output += Math.max(countedOutput, 0);
			cacheRead += message.usage.cacheRead || 0;
			cacheWrite += message.usage.cacheWrite || 0;
			totalTokens += message.usage.totalTokens || 0;
		}

		if (output <= 0) return;

		const wallSeconds = elapsedMs / 1000;
		const generationSeconds = measuredGenerationMs / 1000;
		const tokensPerSecond = generationSeconds > 0 ? output / generationSeconds : output / wallSeconds;
		const durationText =
			generationSeconds > 0
				? `gen ${generationSeconds.toFixed(1)}s of ${wallSeconds.toFixed(1)}s wall`
				: `${wallSeconds.toFixed(1)}s`;
		const reasoningText = reasoningReported ? ` (reasoning ${reasoning.toLocaleString()})` : "";
		const message = `TPS ${tokensPerSecond.toFixed(1)} tok/s. out ${output.toLocaleString()}${reasoningText}, in ${input.toLocaleString()}, cache r/w ${cacheRead.toLocaleString()}/${cacheWrite.toLocaleString()}, total ${totalTokens.toLocaleString()}, ${durationText}`;
		ctx.ui.notify(message, "info");
	});
}
