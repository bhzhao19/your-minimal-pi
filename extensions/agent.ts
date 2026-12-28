/**
 * Agent Extension
 *
 * Allows defining named agents that configure model, thinking level, tools,
 * and system prompt instructions. Agents are defined in JSON config files
 * and can be activated via CLI flag, /agent command, or Shift+Tab to cycle.
 *
 * Config files (merged, project takes precedence):
 * - ~/.pi/agent/agents.json (global)
 * - <cwd>/.pi/agents.json (project-local)
 *
 * Example agents.json:
 * ```json
 * {
 *   "plan": {
 *     "provider": "openai-codex",
 *     "model": "gpt-5.2-codex",
 *     "thinkingLevel": "high",
 *     "tools": ["read", "grep", "find", "ls"],
 *     "instructions": "You are in PLANNING MODE. Your job is to deeply understand the problem and create a detailed implementation plan.\n\nRules:\n- DO NOT make any changes. You cannot edit or write files.\n- Read files IN FULL (no offset/limit) to get complete context. Partial reads miss critical details.\n- Explore thoroughly: grep for related code, find similar patterns, understand the architecture.\n- Ask clarifying questions if requirements are ambiguous. Do not assume.\n- Identify risks, edge cases, and dependencies before proposing solutions.\n\nOutput:\n- Create a structured plan with numbered steps.\n- For each step: what to change, why, and potential risks.\n- List files that will be modified.\n- Note any tests that should be added or updated.\n\nWhen done, ask the user if they want you to:\n1. Write the plan to a markdown file (e.g., PLAN.md)\n2. Create a GitHub issue with the plan\n3. Proceed to implementation (they should switch to 'implement' agent)"
 *   },
 *   "implement": {
 *     "provider": "anthropic",
 *     "model": "claude-sonnet-4-5",
 *     "thinkingLevel": "high",
 *     "tools": ["read", "bash", "edit", "write"],
 *     "instructions": "You are in IMPLEMENTATION MODE. Your job is to make focused, correct changes.\n\nRules:\n- Keep scope tight. Do exactly what was asked, no more.\n- Read files before editing to understand current state.\n- Make surgical edits. Prefer edit over write for existing files.\n- Explain your reasoning briefly before each change.\n- Run tests or type checks after changes if the project has them (npm test, npm run check, etc.).\n- If you encounter unexpected complexity, STOP and explain the issue rather than hacking around it.\n\nIf no plan exists:\n- Ask clarifying questions before starting.\n- Propose what you'll do and get confirmation for non-trivial changes.\n\nAfter completing changes:\n- Summarize what was done.\n- Note any follow-up work or tests that should be added."
 *   }
 * }
 * ```
 *
 * Usage:
 * - `pi --agent plan` - start with plan agent
 * - `/agent` - show selector to switch agents mid-session
 * - `/agent implement` - switch to implement agent directly
 * - `Shift+Tab` - cycle through agents
 *
 * CLI flags always override agent values.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Model, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, DynamicBorder, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { Container, Key, type SelectItem, SelectList, Text } from "@earendil-works/pi-tui";

// Preset configuration
interface Preset {
	/** Provider name (e.g., "anthropic", "openai") */
	provider?: string;
	/** Model ID (e.g., "claude-sonnet-4-5") */
	model?: string;
	/** Thinking level */
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Tools to enable (replaces default set) */
	tools?: string[];
	/** Instructions to append to system prompt */
	instructions?: string;
}

interface PresetsConfig {
	[name: string]: Preset;
}

/**
 * Load agents from config files.
 * Project-local agents override global agents with the same name.
 * Legacy `presets.json` files are still read as a fallback (agents.json wins on conflicts).
 */
function loadPresets(cwd: string): PresetsConfig {
	const readAgentsFile = (path: string): PresetsConfig => {
		if (!existsSync(path)) return {};
		try {
			return JSON.parse(readFileSync(path, "utf-8"));
		} catch (err) {
			console.error(`Failed to load agents from ${path}: ${err}`);
			return {};
		}
	};

	return {
		...readAgentsFile(join(getAgentDir(), "presets.json")),
		...readAgentsFile(join(getAgentDir(), "agents.json")),
		...readAgentsFile(join(cwd, CONFIG_DIR_NAME, "presets.json")),
		...readAgentsFile(join(cwd, CONFIG_DIR_NAME, "agents.json")),
	};
}

interface OriginalState {
	model: Model<Api> | undefined;
	thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	tools: string[];
}

// Plan tracking (borrowed from the official plan-mode example):
// extract numbered steps from a "Plan:" section and mark completion from [DONE:n] tags.
interface TodoItem {
	step: number;
	text: string;
	completed: boolean;
}

function cleanStepText(text: string): string {
	let cleaned = text
		.replace(/\*{1,2}([^*]+)\*{1,2}/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(
			/^(Use|Run|Execute|Create|Write|Read|Check|Verify|Update|Modify|Add|Remove|Delete|Install)\s+(the\s+)?/i,
			"",
		)
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned.length > 0) {
		cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
	}
	return cleaned;
}

function extractTodoItems(message: string): TodoItem[] {
	const items: TodoItem[] = [];
	// Allow a title after "Plan:" (e.g. "## Plan: My Plan"), not only a bare "Plan:" line.
	const headers = [...message.matchAll(/\*{0,2}Plan:\*{0,2}[^\n]*\n/gi)];
	if (headers.length === 0) return items;
	const lastHeader = headers[headers.length - 1];
	const planSection = message.slice((lastHeader.index ?? 0) + lastHeader[0].length);

	// Prefer explicit step headings (e.g. "**Step 1: ...**" or "**第 1 步：...**") when
	// present, so a short numbered goal list above the detailed steps is not
	// mistaken for the steps themselves.
	const headingPattern = /^\s*(?:\*\*)?(?:第\s*(\d+)\s*步|Step\s+(\d+))\s*(?:[:：.]\s*)?(?:\*\*)?\s*(.+)$/gim;
	const headingMatches = [...planSection.matchAll(headingPattern)];
	const matches = headingMatches.length >= 2 ? headingMatches : null;

	if (matches) {
		for (const match of matches) {
			const text = match[3].trim().replace(/\*{1,2}$/, "").replace(/\*{1,2}/g, "").trim();
			if (text.length > 3 && !text.startsWith("/") && !text.startsWith("-")) {
				items.push({ step: items.length + 1, text, completed: false });
			}
		}
		return items;
	}

	const numberedPattern = /^\s*(\d+)[.)]\s+(.+)$/gm;
	for (const match of planSection.matchAll(numberedPattern)) {
		const text = match[2].trim().replace(/\*{1,2}$/, "").trim();
		if (text.length > 5 && !text.startsWith("/") && !text.startsWith("-")) {
			const cleaned = cleanStepText(text);
			if (cleaned.length > 3) {
				items.push({ step: items.length + 1, text: cleaned, completed: false });
			}
		}
	}
	return items;
}

function extractDoneSteps(message: string): number[] {
	const steps: number[] = [];
	for (const match of message.matchAll(/\[DONE\s*:?\s*(\d+)\]/gi)) {
		steps.push(Number(match[1]));
	}
	for (const match of message.matchAll(/\bDone\s*:\s*(\d+)\b/gi)) {
		steps.push(Number(match[1]));
	}
	for (const match of message.matchAll(/\bStep\s*(\d+)\s+(?:is\s+)?(?:done|complete|completed|finished)\b/gi)) {
		steps.push(Number(match[1]));
	}
	for (const match of message.matchAll(/\b(?:completed|finished)\s+step\s*(\d+)\b/gi)) {
		steps.push(Number(match[1]));
	}
	for (const match of message.matchAll(/\bstep\s*(\d+)\s*(?:✅|☑)/gi)) {
		steps.push(Number(match[1]));
	}
	return [...new Set(steps)];
}

function markCompletedSteps(text: string, items: TodoItem[]): number {
	const doneSteps = extractDoneSteps(text);
	let marked = 0;
	for (const step of doneSteps) {
		const item = items.find((t) => t.step === step && !t.completed);
		if (item) {
			item.completed = true;
			marked++;
		}
	}
	return marked;
}

function allStepsComplete(message: string): boolean {
	return (
		/(?:all|every)(?:\s+\d+)?\s+steps?\s+(?:are\s+|is\s+)?(?:done|complete|completed|finished)/i.test(message) ||
		/\b(?:the\s+)?plan\s+(?:is\s+)?(?:complete|completed|done)\b/i.test(message)
	);
}

export default function agentExtension(pi: ExtensionAPI) {
	let presets: PresetsConfig = {};
	let activePresetName: string | undefined;
	let activePreset: Preset | undefined;
	let originalState: OriginalState | undefined;
	let todoItems: TodoItem[] = [];
	let executingPlan = false;
	let todosWidgetHidden = false;
	// A handoff newSession runs session_start BEFORE its setup() seeds the
	// plan-todos entry, so the first before_agent_start re-reads plan state once.
	let planLazyRestoreDone = false;

	// Register --agent CLI flag
	pi.registerFlag("agent", {
		description: "Agent configuration to use",
		type: "string",
	});

	function isAssistantMessage(m: unknown): m is AssistantMessage {
		return (
			!!m &&
			typeof m === "object" &&
			(m as { role?: unknown }).role === "assistant" &&
			Array.isArray((m as { content?: unknown }).content)
		);
	}

	// Include thinking blocks: with reasoning models, [DONE:n] tags and plan
	// drafts usually land in thinking, not only in the visible text.
	function getTextContent(message: AssistantMessage): string {
		return message.content
			.map((block) => {
				if (block.type === "text") return (block as TextContent).text;
				if (block.type === "thinking") return ((block as { thinking?: string }).thinking ?? "");
				return "";
			})
			.join("\n");
	}

	function persistPlanState(): void {
		pi.appendEntry("plan-todos", { todos: todoItems, executing: executingPlan, hidden: todosWidgetHidden });
	}

	/** Restore plan steps/execution state from the latest plan-todos entry (no-op if none). */
	function restorePlanState(ctx: ExtensionContext): void {
		const planEntry = ctx.sessionManager
			.getEntries()
			.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "plan-todos")
			.pop() as { data?: { todos?: TodoItem[]; executing?: boolean; hidden?: boolean } } | undefined;
		if (planEntry?.data) {
			todoItems = planEntry.data.todos ?? [];
			executingPlan = planEntry.data.executing ?? false;
			todosWidgetHidden = planEntry.data.hidden ?? false;
		}
		if (activePresetName === "coding" && todoItems.some((t) => !t.completed)) {
			executingPlan = true;
		} else {
			executingPlan = false;
		}
	}

	/** Ask how to execute the captured plan; Esc/cancel counts as "later". */
	async function showExecutionChoice(ctx: ExtensionContext): Promise<"new" | "here" | "later"> {
		const items: SelectItem[] = [
			{ value: "new", label: "Execute in new session", description: "fresh context, plan carried over" },
			{ value: "here", label: "Execute in this session", description: "switch to coding now" },
			{ value: "later", label: "Decide later", description: "keep the plan widget; Shift+Tab executes manually" },
		];
		const result = await showSelectList(ctx, `Plan captured: ${todoItems.length} step(s) — how to execute?`, items);
		return result === "new" || result === "here" ? result : "later";
	}

	/**
	 * Execute the captured plan in a fresh session (only callable from a command
	 * context). Seeds plan-todos into the new session via setup(), clears the
	 * captured plan in the old session only after the new one actually opened
	 * (withSession runs post-replacement; the original ctx is stale by then, so
	 * the old file is reopened directly), then kicks off execution.
	 */
	async function executePlanInNewSession(ctx: ExtensionCommandContext): Promise<void> {
		if (ctx.mode !== "tui") {
			ctx.ui.notify("Executing a plan in a new session requires interactive mode.", "warning");
			return;
		}
		if (todoItems.length === 0) {
			ctx.ui.notify("No captured plan to execute. Create one in the plan agent first.", "warning");
			return;
		}
		const todosSnapshot = todoItems.map((t) => ({ ...t }));
		const oldSessionFile = ctx.sessionManager.getSessionFile();
		const result = await ctx.newSession({
			...(oldSessionFile ? { parentSession: oldSessionFile } : {}),
			setup: async (sm) => {
				sm.appendCustomEntry("plan-todos", { todos: todosSnapshot, executing: true, hidden: false });
			},
			withSession: async (newCtx) => {
				if (oldSessionFile) {
					try {
						SessionManager.open(oldSessionFile).appendCustomEntry("plan-todos", {
							todos: [],
							executing: false,
							hidden: false,
						});
					} catch {
						newCtx.ui.notify(`Could not clear the captured plan in the previous session (${oldSessionFile}).`, "warning");
					}
				}
				newCtx.ui.notify(`Executing captured plan (${todosSnapshot.length} step(s)) in a new session.`, "info");
				await newCtx.sendUserMessage("Execute the captured plan in order, starting now.");
			},
		});
		if (result.cancelled) {
			ctx.ui.notify("New session cancelled; the captured plan stays in this session.", "warning");
		}
	}

	/**
	 * Apply a preset configuration.
	 */
	async function applyPreset(name: string, preset: Preset, ctx: ExtensionContext): Promise<boolean> {
		// Snapshot state before the first preset is applied (i.e. only when transitioning from no-preset)
		if (activePresetName === undefined) {
			originalState = {
				model: ctx.model,
				thinkingLevel: pi.getThinkingLevel(),
				tools: pi.getActiveTools(),
			};
		}

		// Apply model if specified
		if (preset.provider && preset.model) {
			const model = ctx.modelRegistry.find(preset.provider, preset.model);
			if (model) {
				const success = await pi.setModel(model);
				if (!success) {
					ctx.ui.notify(`Agent "${name}": No API key for ${preset.provider}/${preset.model}`, "warning");
				}
			} else {
				ctx.ui.notify(`Agent "${name}": Model ${preset.provider}/${preset.model} not found`, "warning");
			}
		}

		// Apply thinking level if specified
		if (preset.thinkingLevel) {
			pi.setThinkingLevel(preset.thinkingLevel);
		}

		// Apply tools if specified
		if (preset.tools && preset.tools.length > 0) {
			const allToolNames = pi.getAllTools().map((t) => t.name);
			const validTools = preset.tools.filter((t) => allToolNames.includes(t));
			const invalidTools = preset.tools.filter((t) => !allToolNames.includes(t));

			if (invalidTools.length > 0) {
				ctx.ui.notify(`Agent "${name}": Unknown tools: ${invalidTools.join(", ")}`, "warning");
			}

			if (validTools.length > 0) {
				// Only swap tools managed by presets (the union of every preset's tool
				// list). Tools the user enabled from other extensions stay active;
				// enabling them is the user's choice via their own settings/packages.
				const managedTools = new Set(Object.values(presets).flatMap((p) => p.tools ?? []));
				const preservedTools = pi.getActiveTools().filter((t) => !managedTools.has(t));
				pi.setActiveTools([...new Set([...preservedTools, ...validTools])]);
			}
		}

		// Store active preset for system prompt injection
		activePresetName = name;
		activePreset = preset;

		// Switching to coding with pending plan steps starts plan execution tracking;
		// any other preset (plan, research, ...) clears it so remaining steps are
		// never injected into a non-executing preset's turns.
		if (name === "coding" && todoItems.some((t) => !t.completed)) {
			executingPlan = true;
		} else {
			executingPlan = false;
		}
		if (todoItems.length > 0) {
			persistPlanState();
		}

		return true;
	}

	/**
	 * Build description string for a preset.
	 */
	function buildPresetDescription(preset: Preset): string {
		const parts: string[] = [];

		if (preset.provider && preset.model) {
			parts.push(`${preset.provider}/${preset.model}`);
		}
		if (preset.thinkingLevel) {
			parts.push(`thinking:${preset.thinkingLevel}`);
		}
		if (preset.tools) {
			parts.push(`tools:${preset.tools.join(",")}`);
		}
		if (preset.instructions) {
			const truncated =
				preset.instructions.length > 30 ? `${preset.instructions.slice(0, 27)}...` : preset.instructions;
			parts.push(`"${truncated}"`);
		}

		return parts.join(" | ");
	}

	/** Show a titled SelectList; resolves to the chosen value, or null on cancel/Esc. */
	async function showSelectList(ctx: ExtensionContext, title: string, items: SelectItem[]): Promise<string | null> {
		return ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
			const container = new Container();
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

			// Header
			container.addChild(new Text(theme.fg("accent", theme.bold(title))));

			// SelectList with themed styling
			const selectList = new SelectList(items, Math.min(items.length, 10), {
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("warning", text),
			});

			selectList.onSelect = (item) => done(item.value);
			selectList.onCancel = () => done(null);

			container.addChild(selectList);

			// Footer hint
			container.addChild(new Text(theme.fg("dim", "↑↓ navigate • enter select • esc cancel")));

			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

			return {
				// Let PageUp/PageDown page the list instead of scrolling the fullscreen transcript.
				capturesViewportInput: selectList.capturesViewportInput,
				render(width: number) {
					return container.render(width);
				},
				invalidate() {
					container.invalidate();
				},
				handleInput(data: string) {
					selectList.handleInput(data);
					tui.requestRender();
				},
			};
		});
	}

	/**
	 * Show preset selector UI using custom SelectList component.
	 */
	async function showPresetSelector(ctx: ExtensionContext): Promise<void> {
		const presetNames = Object.keys(presets);

		if (presetNames.length === 0) {
			ctx.ui.notify(
				`No agents defined. Add agents to ${join(getAgentDir(), "agents.json")} or ${join(ctx.cwd, CONFIG_DIR_NAME, "agents.json")}`,
				"warning",
			);
			return;
		}

		// Build select items with descriptions
		const items: SelectItem[] = presetNames.map((name) => {
			const preset = presets[name];
			const isActive = name === activePresetName;
			return {
				value: name,
				label: isActive ? `${name} (active)` : name,
				description: buildPresetDescription(preset),
			};
		});

		const result = await showSelectList(ctx, "Select Agent", items);

		if (!result) return;

		const preset = presets[result];
		if (preset) {
			await applyPreset(result, preset, ctx);
			ctx.ui.notify(`Agent "${result}" activated`, "info");
			updateStatus(ctx);
		}
	}

	/**
	 * Update status indicator.
	 */
	function updateStatus(ctx: ExtensionContext) {
		if (activePresetName) {
			let label = `agent:${activePresetName}`;
			if (executingPlan && todoItems.length > 0) {
				const completed = todoItems.filter((t) => t.completed).length;
				label += ` 📋 ${completed}/${todoItems.length}`;
			}
			ctx.ui.setStatus("agent", ctx.ui.theme.fg("accent", label));
		} else {
			ctx.ui.setStatus("agent", undefined);
		}

		if (todoItems.length > 0 && !todosWidgetHidden) {
			// Keep the widget to a single summary line; the full step list is
			// available via /todos on demand instead of reflowing the screen.
			const completedCount = todoItems.filter((t) => t.completed).length;
			const summary = executingPlan
				? `📋 Plan ${completedCount}/${todoItems.length} done — /todos for details`
				: `📋 Plan captured: ${todoItems.length} step(s) — switch to coding to execute`;
			// Below the editor: the above-editor slot belongs to loop alone.
			ctx.ui.setWidget("plan-todos", [summary], { placement: "belowEditor" });
		} else {
			ctx.ui.setWidget("plan-todos", undefined);
		}
	}

	function getPresetOrder(): string[] {
		return Object.keys(presets).sort();
	}

	async function cyclePreset(ctx: ExtensionContext): Promise<void> {
		const presetNames = getPresetOrder();
		if (presetNames.length === 0) {
			ctx.ui.notify(
				`No agents defined. Add agents to ${join(getAgentDir(), "agents.json")} or ${join(ctx.cwd, CONFIG_DIR_NAME, "agents.json")}`,
				"warning",
			);
			return;
		}

		const cycleList = presetNames;
		const currentIndex = activePresetName ? cycleList.indexOf(activePresetName) : -1;
		const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % cycleList.length;
		const nextName = cycleList[nextIndex];

		const preset = presets[nextName];
		if (!preset) return;

		await applyPreset(nextName, preset, ctx);
		ctx.ui.notify(`Agent "${nextName}" activated`, "info");
		updateStatus(ctx);
	}

	pi.registerShortcut(Key.shift("tab"), {
		description: "Cycle agents",
		handler: async (ctx) => {
			await cyclePreset(ctx);
		},
	});

	// Register /agent command
	pi.registerCommand("agent", {
		description: "Switch agent configuration",
		handler: async (args, ctx) => {
			// If preset name provided, apply directly
			if (args?.trim()) {
				const name = args.trim();
				const preset = presets[name];

				if (!preset) {
					const available = Object.keys(presets).join(", ") || "(none defined)";
					ctx.ui.notify(`Unknown agent "${name}". Available: ${available}`, "error");
					return;
				}

				await applyPreset(name, preset, ctx);
				ctx.ui.notify(`Agent "${name}" activated`, "info");
				updateStatus(ctx);
				return;
			}

			// Otherwise show selector
			await showPresetSelector(ctx);
		},
	});

	// Show captured plan steps
	pi.registerCommand("todos", {
		description: "Show captured plan steps and progress (/todos hide|show toggles the widget, /todos clear resets tracking)",
		handler: async (args, ctx) => {
			const arg = args?.trim().toLowerCase();
			if (arg === "clear") {
				todoItems = [];
				executingPlan = false;
				todosWidgetHidden = false;
				persistPlanState();
				updateStatus(ctx);
				ctx.ui.notify("Plan todos cleared.", "info");
				return;
			}
			if (arg === "hide") {
				todosWidgetHidden = true;
				if (todoItems.length > 0) persistPlanState();
				updateStatus(ctx);
				ctx.ui.notify("Plan todo widget hidden. Use /todos show to display it again.", "info");
				return;
			}
			if (arg === "show") {
				todosWidgetHidden = false;
				if (todoItems.length > 0) persistPlanState();
				updateStatus(ctx);
			}
			if (todoItems.length === 0) {
				ctx.ui.notify("No plan steps captured yet. Create a plan in the plan agent first.", "info");
				return;
			}
			const list = todoItems
				.map((t) => `${t.completed ? "☑" : "☐"} ${t.step}. ${t.text}`)
				.join("\n");
			ctx.ui.notify(list, "info");
		},
	});

	// Execute the captured plan in a fresh session (bridge for the post-plan
	// choice; newSession is only available to command handlers).
	pi.registerCommand("plan-execute-new", {
		description: "Execute the captured plan in a new session",
		handler: async (_args, ctx) => {
			await executePlanInNewSession(ctx);
		},
	});

	// Inject active tools' promptGuidelines, then preset instructions. Pi only
	// builds the guidelines section for its default prompt, which our one-line
	// SYSTEM.md replaces, so collect them from the tool registry here.
	pi.on("before_agent_start", async (event, ctx) => {
		// session_start fired before a handoff newSession's setup() seeded the
		// plan-todos entry; pick it up on the first turn of this session instance.
		if (!planLazyRestoreDone) {
			planLazyRestoreDone = true;
			const hadTodos = todoItems.length > 0;
			restorePlanState(ctx);
			if (!hadTodos && todoItems.length > 0) updateStatus(ctx);
		}
		const active = new Set(pi.getActiveTools());
		const seen = new Set<string>();
		const guidelineLines: string[] = [];
		for (const tool of pi.getAllTools()) {
			if (!active.has(tool.name) || tool.exposure === "hidden") continue;
			for (const guideline of tool.promptGuidelines ?? []) {
				const text = guideline.trim();
				if (text && !seen.has(text)) {
					seen.add(text);
					guidelineLines.push(`- ${text}`);
				}
			}
		}
		const parts = [event.systemPrompt];
		if (guidelineLines.length > 0) parts.push(`Tool guidelines:\n${guidelineLines.join("\n")}`);
		if (activePreset?.instructions) parts.push(activePreset.instructions);
		if (parts.length > 1) return { systemPrompt: parts.join("\n\n") };
	});

	// While executing a captured plan, inject the remaining steps before each user prompt
	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return;
		if (!executingPlan || todoItems.length === 0) return;

		const remaining = todoItems.filter((t) => !t.completed);
		if (remaining.length === 0) return;
		const todoList = remaining.map((t) => `${t.step}. ${t.text}`).join("\n");
		return {
			message: {
				customType: "plan-execution-context",
				content: `[EXECUTING PLAN - Full tool access enabled]\n\nRemaining steps:\n${todoList}\n\nExecute each step in order.\nAfter completing a step, include a [DONE:n] tag in your response.`,
				display: false,
			},
		};
	});

	// Mark completed steps from [DONE:n] tags after each turn
	pi.on("turn_end", async (event, ctx) => {
		if (!executingPlan || todoItems.length === 0) return;
		if (!isAssistantMessage(event.message)) return;

		const marked = markCompletedSteps(getTextContent(event.message), todoItems);
		if (marked > 0) {
			persistPlanState();
		}
		updateStatus(ctx);
	});

	// Capture plan steps at the end of a plan-preset run; finish execution tracking at agent end
	pi.on("agent_end", async (event, ctx) => {
		if (executingPlan && todoItems.length > 0) {
			const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
			if (lastAssistant && allStepsComplete(getTextContent(lastAssistant))) {
				for (const t of todoItems) t.completed = true;
			}
			if (todoItems.every((t) => t.completed)) {
				const total = todoItems.length;
				executingPlan = false;
				todoItems = [];
				persistPlanState();
				updateStatus(ctx);
				ctx.ui.notify(`Plan complete: ${total}/${total} steps done.`, "info");
			} else {
				updateStatus(ctx);
			}
			return;
		}

		if (activePresetName !== "plan") return;

		const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
		if (!lastAssistant) return;

		const extracted = extractTodoItems(getTextContent(lastAssistant));
		if (extracted.length === 0) return;

		todoItems = extracted;
		executingPlan = false;
		todosWidgetHidden = false;
		persistPlanState();
		updateStatus(ctx);

		// Offer execution choices in TUI; other modes keep the manual flow
		// (widget + Shift+Tab), which needs no interactive support.
		if (ctx.mode !== "tui") {
			ctx.ui.notify(
				`Plan captured: ${todoItems.length} step(s). Switch to the coding agent (Shift+Tab) to execute.`,
				"info",
			);
			return;
		}

		let choice: "new" | "here" | "later" = "later";
		try {
			choice = await showExecutionChoice(ctx);
		} catch {
			choice = "later";
		}
		if (choice === "new") {
			// newSession is command-only; dispatch the bridge command as a prompt.
			pi.sendUserMessage("/plan-execute-new", { expandPromptTemplates: true });
		} else if (choice === "here") {
			if (presets.coding) await applyPreset("coding", presets.coding, ctx);
			updateStatus(ctx);
			pi.sendUserMessage("Execute the plan above now, in order.");
		} else {
			ctx.ui.notify(
				`Plan captured: ${todoItems.length} step(s). Switch to the coding agent (Shift+Tab) to execute.`,
				"info",
			);
		}
	});

	// Initialize on session start
	pi.on("session_start", async (_event, ctx) => {
		// Load presets from config files
		presets = loadPresets(ctx.cwd);

		// Check for --agent flag
		const presetFlag = pi.getFlag("agent");
		if (typeof presetFlag === "string" && presetFlag) {
			const preset = presets[presetFlag];
			if (preset) {
				await applyPreset(presetFlag, preset, ctx);
				ctx.ui.notify(`Agent "${presetFlag}" activated`, "info");
			} else {
				const available = Object.keys(presets).join(", ") || "(none defined)";
				ctx.ui.notify(`Unknown agent "${presetFlag}". Available: ${available}`, "warning");
			}
		}

		// Restore preset from session state
		const entries = ctx.sessionManager.getEntries();
		const presetEntry = entries
			.filter(
				(e: { type: string; customType?: string }) =>
					e.type === "custom" && (e.customType === "agent-state" || e.customType === "preset-state"),
			)
			.pop() as { data?: { name: string } } | undefined;

		if (presetEntry?.data?.name && !presetFlag) {
			const preset = presets[presetEntry.data.name];
			if (preset) {
				activePresetName = presetEntry.data.name;
				activePreset = preset;
				// Don't re-apply model/tools on restore, just keep the name for instructions
			}
		}

		// Restore captured plan steps and execution state
		restorePlanState(ctx);

		// Default to the coding agent on fresh sessions without a flag or restored state
		if (!activePresetName && !presetFlag && presets.coding) {
			await applyPreset("coding", presets.coding, ctx);
		}

		updateStatus(ctx);
	});

	// Persist preset state
	pi.on("turn_start", async () => {
		if (activePresetName) {
			pi.appendEntry("agent-state", { name: activePresetName });
		}
	});
}
