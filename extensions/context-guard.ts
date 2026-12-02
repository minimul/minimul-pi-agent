import {
	compact,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

// Model-aware compaction thresholds:
// - Models with a pricing tier cliff (e.g. gpt-6.2-sol's 2x jump at 272k):
//   auto-compact at 200k (or 75% of the cliff, whichever is lower).
// - Flat-priced 1M models (e.g. gemini-4-neon):
//   notify once at 200k so finished tasks can /new for free, hard auto-compact at 350k.
const TIERED_AUTO_COMPACT_TOKENS = 200_000;
const FLAT_NOTIFY_TOKENS = 200_000;
const FLAT_HARD_COMPACT_TOKENS = 350_000;

// Stale-cache guard: prompt before paying a large cold prefill after an idle pause.
const STALE_CACHE_IDLE_MS = 5 * 60 * 1000;
const STALE_CACHE_MIN_TOKENS = 100_000;
const STALE_CACHE_MIN_COST_USD = 0.15;

// Cheap, fast OpenRouter Flash models used to run compaction at `low` thinking
// instead of burning the active model (e.g. gemini-4-neon @ xhigh).
const COMPACTION_MODELS = [
	{ provider: "openrouter", id: "google/gemini-3.8-flash" },
	{ provider: "openrouter", id: "google/gemini-3-flash-preview" },
	{ provider: "openrouter", id: "google/gemini-2.5-flash-lite" },
] as const;

const DEFAULT_COMPACT_INSTRUCTIONS =
	"Summarize previous discussion, user requirements, decisions made, files modified, and unresolved issues concisely. Preserve technical specifics and omit raw terminal outputs or file dumps.";

interface ThresholdPolicy {
	mode: "tiered" | "flat";
	softNotifyTokens: number | null;
	autoCompactTokens: number;
	tierCliffTokens: number | null;
}

function getThresholdPolicy(ctx: ExtensionContext): ThresholdPolicy {
	const tiers = ctx.model?.cost?.tiers;
	if (Array.isArray(tiers) && tiers.length > 0) {
		const cliff = Math.min(...tiers.map((t) => t.inputTokensAbove));
		return {
			mode: "tiered",
			softNotifyTokens: null,
			autoCompactTokens: Math.min(TIERED_AUTO_COMPACT_TOKENS, Math.floor(cliff * 0.75)),
			tierCliffTokens: cliff,
		};
	}

	return {
		mode: "flat",
		softNotifyTokens: FLAT_NOTIFY_TOKENS,
		autoCompactTokens: FLAT_HARD_COMPACT_TOKENS,
		tierCliffTokens: null,
	};
}

function findCompactionModel(ctx: ExtensionContext) {
	for (const candidate of COMPACTION_MODELS) {
		const model = ctx.modelRegistry.find(candidate.provider, candidate.id);
		if (model) return model;
	}
	return undefined;
}

function estimateColdPrefillUsd(ctx: ExtensionContext, tokens: number): number | null {
	const rate = ctx.model?.cost?.input;
	if (typeof rate !== "number" || rate <= 0) return null;
	return (tokens / 1_000_000) * rate;
}

function getLastAssistantTimestamp(ctx: ExtensionContext): number | null {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message" && entry.message.role === "assistant") {
			if (typeof entry.message.timestamp === "number") {
				return entry.message.timestamp;
			}
			const parsed = Date.parse(entry.timestamp);
			if (!Number.isNaN(parsed)) return parsed;
		}
	}
	return null;
}

export default function (pi: ExtensionAPI) {
	let isCompacting = false;
	let notifiedSoftCeiling = false;
	let lastActivityAt: number | null = null;

	const runCompaction = (ctx: ExtensionContext, customInstructions?: string): Promise<boolean> => {
		if (isCompacting) return Promise.resolve(false);
		isCompacting = true;

		return new Promise<boolean>((resolve) => {
			ctx.compact({
				customInstructions: customInstructions || DEFAULT_COMPACT_INSTRUCTIONS,
				onComplete: () => {
					isCompacting = false;
					notifiedSoftCeiling = false;
					lastActivityAt = Date.now();
					if (ctx.hasUI) {
						const usage = ctx.getContextUsage();
						const tokenStr = usage?.tokens ? `${usage.tokens.toLocaleString()} tokens` : "compacted";
						ctx.ui.notify(`[context-guard] Compaction complete. Context size now at ${tokenStr}.`, "info");
					}
					resolve(true);
				},
				onError: (error) => {
					isCompacting = false;
					if (ctx.hasUI) {
						ctx.ui.notify(`[context-guard] Compaction failed: ${error.message}`, "error");
					}
					resolve(false);
				},
			});
		});
	};

	// Initialize session state (including last assistant timestamp for resumed sessions)
	pi.on("session_start", (_event, ctx) => {
		isCompacting = false;
		notifiedSoftCeiling = false;
		lastActivityAt = getLastAssistantTimestamp(ctx);
	});

	pi.on("session_compact", () => {
		isCompacting = false;
		notifiedSoftCeiling = false;
		lastActivityAt = Date.now();
	});

	pi.on("turn_end", () => {
		lastActivityAt = Date.now();
	});

	// #2: Offload compaction summarization to a cheap Flash model at `low` thinking
	pi.on("session_before_compact", async (event, ctx) => {
		const flashModel = findCompactionModel(ctx);
		if (!flashModel) return;

		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(flashModel);
		if (!auth.ok || (!auth.apiKey && !auth.headers)) return;

		if (ctx.hasUI) {
			ctx.ui.notify(
				`[context-guard] Compacting ${event.preparation.tokensBefore.toLocaleString()} tokens with ${flashModel.id} (low thinking)...`,
				"info",
			);
		}

		try {
			const result = await compact(
				event.preparation,
				flashModel,
				auth.apiKey,
				auth.headers,
				event.customInstructions,
				event.signal,
				"low",
			);
			return { compaction: result };
		} catch (error) {
			if (event.signal.aborted) {
				return { cancel: true };
			}
			const message = error instanceof Error ? error.message : String(error);
			if (ctx.hasUI) {
				ctx.ui.notify(
					`[context-guard] Flash compaction failed (${message}); falling back to default model.`,
					"warning",
				);
			}
			return;
		}
	});

	// #3: Model-aware threshold check after the agent settles (never mid-turn)
	pi.on("agent_settled", (event, ctx) => {
		lastActivityAt = Date.now();
		if (event.aborted || !ctx.isIdle()) return;

		const usage = ctx.getContextUsage();
		const currentTokens = usage?.tokens ?? null;
		if (currentTokens === null) return;

		const policy = getThresholdPolicy(ctx);

		if (currentTokens >= policy.autoCompactTokens) {
			if (ctx.hasUI) {
				const reason = policy.tierCliffTokens
					? `approaching ${policy.tierCliffTokens.toLocaleString()}-token pricing cliff`
					: `hard ceiling ${policy.autoCompactTokens.toLocaleString()}`;
				ctx.ui.notify(
					`[context-guard] ${currentTokens.toLocaleString()} tokens (${reason}). Compacting older turns...`,
					"info",
				);
			}
			void runCompaction(ctx);
			return;
		}

		if (policy.softNotifyTokens !== null && currentTokens >= policy.softNotifyTokens && !notifiedSoftCeiling) {
			notifiedSoftCeiling = true;
			if (ctx.hasUI) {
				const estCold = estimateColdPrefillUsd(ctx, currentTokens);
				const coldNote = estCold !== null ? ` (~$${estCold.toFixed(2)} if cache misses)` : "";
				ctx.ui.notify(
					`[context-guard] Context is ${currentTokens.toLocaleString()} tokens${coldNote} on flat-priced ${ctx.model?.id ?? "model"}. Use /new if switching tasks, or /compact (Flash) to trim.`,
					"warning",
				);
			}
		}
	});

	// #4: Stale-cache guard before paying a large cold prefill after an idle pause
	pi.on("input", async (event, ctx) => {
		if (
			!ctx.hasUI ||
			event.source !== "interactive" ||
			event.streamingBehavior !== undefined ||
			!ctx.isIdle() ||
			isCompacting ||
			event.text.trimStart().startsWith("/")
		) {
			return { action: "continue" };
		}

		if (lastActivityAt === null) {
			lastActivityAt = getLastAssistantTimestamp(ctx);
		}
		if (lastActivityAt === null) {
			return { action: "continue" };
		}

		const idleMs = Date.now() - lastActivityAt;
		if (idleMs < STALE_CACHE_IDLE_MS) {
			return { action: "continue" };
		}

		const tokens = ctx.getContextUsage()?.tokens ?? null;
		if (tokens === null || tokens < STALE_CACHE_MIN_TOKENS) {
			return { action: "continue" };
		}

		const estCold = estimateColdPrefillUsd(ctx, tokens);
		if (estCold !== null && estCold < STALE_CACHE_MIN_COST_USD) {
			return { action: "continue" };
		}

		const idleMinutes = Math.round(idleMs / 60_000);
		const costLabel = estCold !== null ? `~$${estCold.toFixed(2)} cold prefill` : "likely cold prefill";
		const compactOption = "Compact with Flash first, then send";
		const continueOption = `Continue anyway (${costLabel})`;
		const cancelOption = "Cancel (keep prompt in editor)";

		const choice = await ctx.ui.select(
			`Idle ${idleMinutes}m with ${tokens.toLocaleString()} tokens (${costLabel}).`,
			[compactOption, continueOption, cancelOption],
		);

		if (choice === continueOption) {
			lastActivityAt = Date.now();
			return { action: "continue" };
		}

		if (choice === compactOption) {
			const ok = await runCompaction(ctx);
			if (ok) {
				return { action: "continue" };
			}
			ctx.ui.setEditorText(event.text);
			return { action: "handled" };
		}

		// Cancel or Escape: keep the user's draft in the editor so they can /new or edit
		ctx.ui.setEditorText(event.text);
		ctx.ui.notify("[context-guard] Send cancelled. Run /new for a fresh session or press Enter to retry.", "info");
		return { action: "handled" };
	});

	// Command to quickly inspect context status and active guard policies
	pi.registerCommand("context", {
		description: "Display current token count, context window usage, and guard limits",
		handler: async (_args, ctx) => {
			const usage = ctx.getContextUsage();
			if (!usage) {
				if (ctx.hasUI) ctx.ui.notify("Context usage details currently unavailable", "warning");
				return;
			}

			const policy = getThresholdPolicy(ctx);
			const flashModel = findCompactionModel(ctx);
			const current = usage.tokens !== null ? usage.tokens.toLocaleString() : "estimating...";
			const window = usage.contextWindow.toLocaleString();
			const pct = usage.percent !== null ? `${usage.percent.toFixed(1)}%` : "N/A";
			const estCold = usage.tokens !== null ? estimateColdPrefillUsd(ctx, usage.tokens) : null;
			const idleMin = lastActivityAt !== null ? Math.floor((Date.now() - lastActivityAt) / 60_000) : null;

			const lines = [
				`Model: ${ctx.model?.id ?? "unknown"} (${policy.mode === "tiered" ? `tier cliff at ${policy.tierCliffTokens?.toLocaleString()}` : "flat pricing"})`,
				`Current tokens: ${current} / ${window} (${pct})${estCold !== null ? ` | cold prefill ~$${estCold.toFixed(2)}` : ""}`,
				policy.softNotifyTokens !== null
					? `Thresholds: notify at ${policy.softNotifyTokens.toLocaleString()}, auto-compact at ${policy.autoCompactTokens.toLocaleString()} (on agent_settled)`
					: `Auto-compact: ${policy.autoCompactTokens.toLocaleString()} tokens (on agent_settled)`,
				`Compaction model: ${flashModel ? `${flashModel.id} (low thinking)` : "active model (fallback)"}`,
				`Stale-cache guard: idle >= ${STALE_CACHE_IDLE_MS / 60_000}m & >= ${STALE_CACHE_MIN_TOKENS.toLocaleString()} tokens${idleMin !== null ? ` (idle ${idleMin}m)` : ""}`,
			];

			if (ctx.hasUI) {
				ctx.ui.notify(lines.join("\n"), "info");
			}
		},
	});
}
