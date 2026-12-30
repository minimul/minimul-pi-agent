import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const STATE_ENTRY = "goal-state";
const CONTINUE_MSG_TYPE = "goal-continue";
const UI_ID = "goal-loop";
const COMPLETE_TOOL = "goal_complete";
const DEFAULT_MAX_ITERATIONS = 5;
const MAX_ALLOWED_ITERATIONS = 50;
const DEFAULT_TIMEOUT_SEC = 120;
const MAX_OUTPUT_CHARS = 3000;

interface GoalState {
	active: boolean;
	goal: string;
	untilCmd?: string;
	iteration: number;
	maxIterations: number;
	timeoutSec: number;
	completed?: boolean;
	completionSummary?: string;
	lastCheckExit?: number;
	lastCheckSummary?: string;
}

const INACTIVE_STATE: GoalState = {
	active: false,
	goal: "",
	iteration: 0,
	maxIterations: DEFAULT_MAX_ITERATIONS,
	timeoutSec: DEFAULT_TIMEOUT_SEC,
};

interface ParsedArgs {
	subcommand?: "status" | "stop";
	goal: string;
	untilCmd?: string;
	maxIterations: number;
	timeoutSec: number;
	error?: string;
}

function tokenize(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escape = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (escape) {
			current += ch;
			escape = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escape = true;
			continue;
		}
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0) tokens.push(current);
	return tokens;
}

function parseGoalArgs(raw: string): ParsedArgs {
	const trimmed = raw.trim();
	if (!trimmed) {
		return {
			subcommand: "status",
			goal: "",
			maxIterations: DEFAULT_MAX_ITERATIONS,
			timeoutSec: DEFAULT_TIMEOUT_SEC,
		};
	}

	const tokens = tokenize(trimmed);
	if (tokens.length === 1 && (tokens[0] === "stop" || tokens[0] === "clear")) {
		return {
			subcommand: "stop",
			goal: "",
			maxIterations: DEFAULT_MAX_ITERATIONS,
			timeoutSec: DEFAULT_TIMEOUT_SEC,
		};
	}
	if (tokens.length === 1 && tokens[0] === "status") {
		return {
			subcommand: "status",
			goal: "",
			maxIterations: DEFAULT_MAX_ITERATIONS,
			timeoutSec: DEFAULT_TIMEOUT_SEC,
		};
	}

	let untilCmd: string | undefined;
	let maxIterations = DEFAULT_MAX_ITERATIONS;
	let timeoutSec = DEFAULT_TIMEOUT_SEC;
	const goalParts: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok === "--until") {
			const next = tokens[++i];
			if (!next) return { goal: "", maxIterations, timeoutSec, error: "Missing value for --until" };
			untilCmd = next;
		} else if (tok.startsWith("--until=")) {
			untilCmd = tok.slice("--until=".length);
		} else if (tok === "--max") {
			const next = tokens[++i];
			const parsed = Number.parseInt(next ?? "", 10);
			if (!Number.isFinite(parsed) || parsed < 1) {
				return { goal: "", maxIterations, timeoutSec, error: "Invalid value for --max (must be >= 1)" };
			}
			maxIterations = Math.min(parsed, MAX_ALLOWED_ITERATIONS);
		} else if (tok.startsWith("--max=")) {
			const parsed = Number.parseInt(tok.slice("--max=".length), 10);
			if (!Number.isFinite(parsed) || parsed < 1) {
				return { goal: "", maxIterations, timeoutSec, error: "Invalid value for --max (must be >= 1)" };
			}
			maxIterations = Math.min(parsed, MAX_ALLOWED_ITERATIONS);
		} else if (tok === "--timeout") {
			const next = tokens[++i];
			const parsed = Number.parseInt(next ?? "", 10);
			if (!Number.isFinite(parsed) || parsed < 1) {
				return { goal: "", maxIterations, timeoutSec, error: "Invalid value for --timeout (seconds >= 1)" };
			}
			timeoutSec = parsed;
		} else if (tok.startsWith("--timeout=")) {
			const parsed = Number.parseInt(tok.slice("--timeout=".length), 10);
			if (!Number.isFinite(parsed) || parsed < 1) {
				return { goal: "", maxIterations, timeoutSec, error: "Invalid value for --timeout (seconds >= 1)" };
			}
			timeoutSec = parsed;
		} else {
			goalParts.push(tok);
		}
	}

	const goal = goalParts.join(" ").trim();
	if (!goal) {
		return {
			goal: "",
			untilCmd,
			maxIterations,
			timeoutSec,
			error: 'Usage: /goal [--until "<cmd>"] [--max N] [--timeout S] <goal> | /goal stop',
		};
	}

	return { goal, untilCmd, maxIterations, timeoutSec };
}

function truncateTail(text: string, maxChars: number): string {
	const cleaned = text.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `...(truncated)\n${cleaned.slice(-maxChars)}`;
}

export default function goalLoopExtension(pi: ExtensionAPI): void {
	let state: GoalState = { ...INACTIVE_STATE };

	function syncCompleteTool(): void {
		const activeTools = pi.getActiveTools();
		const wantsTool = state.active && !state.untilCmd;
		const hasTool = activeTools.includes(COMPLETE_TOOL);

		if (wantsTool && !hasTool) {
			pi.setActiveTools([...activeTools, COMPLETE_TOOL]);
		} else if (!wantsTool && hasTool) {
			pi.setActiveTools(activeTools.filter((name) => name !== COMPLETE_TOOL));
		}
	}

	function updateUI(ctx: ExtensionContext, checking = false): void {
		if (!ctx.hasUI) return;
		if (!state.active) {
			ctx.ui.setStatus(UI_ID, undefined);
			ctx.ui.setWidget(UI_ID, undefined);
			return;
		}

		const theme = ctx.ui.theme;
		const label = checking
			? `goal ${state.iteration}/${state.maxIterations} (checking...)`
			: `goal ${state.iteration}/${state.maxIterations}`;
		ctx.ui.setStatus(UI_ID, theme.fg("accent", label));

		const lines = [
			`${theme.fg("accent", `Goal [${state.iteration}/${state.maxIterations}]:`)} ${state.goal}`,
		];
		if (state.untilCmd) {
			const suffix =
				state.lastCheckExit !== undefined
					? ` (last exit ${state.lastCheckExit})`
					: "";
			lines.push(theme.fg("muted", `Check: ${state.untilCmd}${suffix}`));
		} else {
			lines.push(theme.fg("muted", `Stop: call ${COMPLETE_TOOL} or /goal stop`));
		}
		ctx.ui.setWidget(UI_ID, lines);
	}

	function reconstructState(ctx: ExtensionContext): void {
		state = { ...INACTIVE_STATE };
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === STATE_ENTRY && entry.data) {
				state = { ...INACTIVE_STATE, ...(entry.data as Partial<GoalState>) };
			}
		}
		syncCompleteTool();
		updateUI(ctx);
	}

	pi.registerTool({
		name: COMPLETE_TOOL,
		label: "Goal Complete",
		description: "Signal that the active open-ended /goal has been achieved and stop the autonomous loop.",
		promptSnippet: "Signal that the active /goal is complete and stop the loop",
		promptGuidelines: [
			`Call ${COMPLETE_TOOL} only after you have verified the active /goal is fully achieved.`,
		],
		defaultActive: false,
		parameters: Type.Object({
			summary: Type.String({ description: "Concise summary of how the goal was verified and achieved." }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!state.active) {
				return {
					content: [{ type: "text", text: "No active goal loop." }],
					details: { active: false },
				};
			}
			state = {
				...state,
				completed: true,
				completionSummary: params.summary,
			};
			pi.appendEntry(STATE_ENTRY, state);
			updateUI(ctx);
			return {
				content: [{ type: "text", text: `Goal marked complete: ${params.summary}` }],
				details: { completed: true, summary: params.summary },
			};
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		reconstructState(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		reconstructState(ctx);
	});

	pi.on("before_agent_start", async (event) => {
		if (!state.active) {
			delete event.systemPromptOptions.sections.active_goal;
			return;
		}

		const stopCondition = state.untilCmd
			? `Completion check (runs automatically after each turn): \`${state.untilCmd}\` must exit 0.`
			: `When the goal is fully achieved and verified, call \`${COMPLETE_TOOL}\` with a concise summary.`;

		event.systemPromptOptions.sections.active_goal = [
			`Active goal (iteration ${state.iteration}/${state.maxIterations}): ${state.goal}`,
			stopCondition,
			"Do not stop early with a plan or partial work — keep executing until the goal is actually satisfied.",
		].join("\n");
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!state.active) return;

		// Open-ended goal completed via goal_complete tool
		if (!state.untilCmd && state.completed) {
			const summary = state.completionSummary || "Completed";
			state = { ...INACTIVE_STATE };
			syncCompleteTool();
			updateUI(ctx);
			if (ctx.hasUI) ctx.ui.notify(`Goal achieved: ${summary}`, "info");
			return {
				entries: [
					...event.entries,
					{ type: "custom", customType: STATE_ENTRY, data: state },
				],
				continue: false,
			};
		}

		let checkOutput = "";
		let checkExit: number | undefined;

		if (state.untilCmd) {
			updateUI(ctx, true);
			const result = await pi.exec("bash", ["-lc", state.untilCmd], {
				cwd: ctx.cwd,
				timeout: state.timeoutSec * 1000,
				maxBuffer: 2 * 1024 * 1024,
			});

			checkExit = result.code;
			const combined = [result.stdout, result.stderr].filter(Boolean).join("\n");
			checkOutput = truncateTail(combined, MAX_OUTPUT_CHARS);

			if (result.code === 0 && !result.killed) {
				const finishedIter = state.iteration;
				const finishedMax = state.maxIterations;
				state = { ...INACTIVE_STATE };
				syncCompleteTool();
				updateUI(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Goal check passed on iteration ${finishedIter}/${finishedMax}.`,
						"info",
					);
				}
				return {
					entries: [
						...event.entries,
						{ type: "custom", customType: STATE_ENTRY, data: state },
					],
					continue: false,
				};
			}
		}

		// Iteration cap reached
		if (state.iteration >= state.maxIterations) {
			const max = state.maxIterations;
			state = { ...INACTIVE_STATE };
			syncCompleteTool();
			updateUI(ctx);
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Goal loop stopped after ${max}/${max} iterations without passing.`,
					"warning",
				);
			}
			return {
				entries: [
					...event.entries,
					{ type: "custom", customType: STATE_ENTRY, data: state },
				],
				continue: false,
			};
		}

		// Continue to next iteration
		const nextState: GoalState = {
			...state,
			iteration: state.iteration + 1,
			lastCheckExit: checkExit,
			lastCheckSummary: checkOutput ? checkOutput.slice(0, 200) : undefined,
		};
		state = nextState;
		updateUI(ctx);

		const continuationPrompt = state.untilCmd
			? [
					`Goal loop iteration ${state.iteration}/${state.maxIterations} — check failed (exit ${checkExit}):`,
					`Command: \`${state.untilCmd}\``,
					checkOutput ? `Output:\n\`\`\`\n${checkOutput}\n\`\`\`` : "(no output)",
					`Continue working toward the goal: ${state.goal}`,
				].join("\n\n")
			: [
					`Goal loop iteration ${state.iteration}/${state.maxIterations} — \`${COMPLETE_TOOL}\` has not been called yet.`,
					`Continue working toward the goal: ${state.goal}`,
					`When verified complete, call \`${COMPLETE_TOOL}\`.`,
				].join("\n\n");

		return {
			entries: [
				...event.entries,
				{ type: "custom", customType: STATE_ENTRY, data: state },
				{
					type: "custom_message",
					customType: CONTINUE_MSG_TYPE,
					content: continuationPrompt,
					display: true,
				},
			],
			continue: true,
		};
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted && state.active) {
			state = { ...INACTIVE_STATE };
			pi.appendEntry(STATE_ENTRY, state);
			syncCompleteTool();
			updateUI(ctx);
			if (ctx.hasUI) ctx.ui.notify("Goal loop stopped (aborted).", "warning");
		}
	});

	pi.registerCommand("goal", {
		description: 'Loop until a goal or check passes: /goal [--until "<cmd>"] [--max N] <goal> | /goal stop',
		handler: async (args, ctx) => {
			const parsed = parseGoalArgs(args);
			if (parsed.error) {
				ctx.ui.notify(parsed.error, "warning");
				return;
			}

			if (parsed.subcommand === "stop") {
				if (!state.active) {
					ctx.ui.notify("No active goal loop.", "info");
					return;
				}
				state = { ...INACTIVE_STATE };
				pi.appendEntry(STATE_ENTRY, state);
				syncCompleteTool();
				updateUI(ctx);
				ctx.ui.notify("Goal loop stopped.", "info");
				return;
			}

			if (parsed.subcommand === "status") {
				if (!state.active) {
					ctx.ui.notify(
						'No active goal. Usage: /goal [--until "<cmd>"] [--max N] <goal>',
						"info",
					);
					return;
				}
				const checkInfo = state.untilCmd ? ` | until: ${state.untilCmd}` : " | mode: open-ended";
				ctx.ui.notify(
					`Goal [${state.iteration}/${state.maxIterations}]: ${state.goal}${checkInfo}`,
					"info",
				);
				return;
			}

			state = {
				active: true,
				goal: parsed.goal,
				untilCmd: parsed.untilCmd,
				iteration: 1,
				maxIterations: parsed.maxIterations,
				timeoutSec: parsed.timeoutSec,
				completed: false,
			};
			pi.appendEntry(STATE_ENTRY, state);
			syncCompleteTool();
			updateUI(ctx);

			const kickoff = parsed.untilCmd
				? `Goal: ${parsed.goal}\n\nVerification command (must exit 0): \`${parsed.untilCmd}\``
				: `Goal: ${parsed.goal}\n\nKeep working until verified complete, then call \`${COMPLETE_TOOL}\`.`;

			if (ctx.isIdle()) {
				pi.sendUserMessage(kickoff);
			} else {
				pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
				ctx.ui.notify("Goal queued as follow-up.", "info");
			}
		},
	});
}
