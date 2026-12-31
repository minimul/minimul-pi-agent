/**
 * SerpApi Permission Gate Extension
 *
 * Prompts for confirmation before executing any SerpApi tool call:
 * - Direct MCP tools (`mcp__serpapi__*`)
 * - Codemode scripts invoking `mcp__serpapi` tools or `serpapi.com`
 * - Bash commands hitting `serpapi.com`
 *
 * Provides choices to allow once, allow for the current turn, allow for the
 * current session, or deny. Use `/serpapi-gate` to inspect or reset state.
 */

import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";

const CODEMODE_SERPAPI_RE =
	/\btools\s*\.\s*mcp__serpapi\b|\bmcp__serpapi__\w+|\bserpapi\.com\b/i;
const BASH_SERPAPI_RE = /\bserpapi\.com\b/i;

function describeSerpApiCall(event: ToolCallEvent): string | null {
	const name = event.toolName;
	const input = (event.input ?? {}) as Record<string, unknown>;

	if (name.startsWith("mcp__serpapi")) {
		const params = input.params as Record<string, unknown> | undefined;
		const engine = typeof params?.engine === "string" ? params.engine : undefined;
		const query =
			typeof params?.q === "string"
				? params.q
				: typeof params?.url === "string"
					? params.url
					: typeof params?.data_id === "string"
						? `data_id=${params.data_id}`
						: undefined;
		const details = [engine && `engine=${engine}`, query && `q=${JSON.stringify(query)}`]
			.filter(Boolean)
			.join(", ");
		return details ? `${name} (${details})` : name;
	}

	if (name === "codemode") {
		const code = typeof input.code === "string" ? input.code : "";
		if (!CODEMODE_SERPAPI_RE.test(code)) return null;
		const calls = code.match(/mcp__serpapi__\w+/g);
		const countNote = calls ? ` (${calls.length} reference${calls.length === 1 ? "" : "s"})` : "";
		const preview = code.replace(/\s+/g, " ").trim().slice(0, 140);
		return `codemode using SerpApi${countNote}\n  ${preview}${code.length > 140 ? "…" : ""}`;
	}

	if (name === "bash") {
		const command = typeof input.command === "string" ? input.command : "";
		if (!BASH_SERPAPI_RE.test(command)) return null;
		const preview = command.replace(/\s+/g, " ").trim().slice(0, 140);
		return `bash hitting serpapi.com\n  ${preview}${command.length > 140 ? "…" : ""}`;
	}

	return null;
}

export default function serpapiGateExtension(pi: ExtensionAPI) {
	let allowTurn = false;
	let allowSession = false;
	let promptChain: Promise<void> = Promise.resolve();

	const resetSession = () => {
		allowTurn = false;
		allowSession = false;
	};

	pi.on("session_start", () => {
		resetSession();
	});

	pi.on("session_switch", () => {
		resetSession();
	});

	pi.on("turn_end", () => {
		allowTurn = false;
	});

	pi.on("tool_call", async (event, ctx) => {
		const summary = describeSerpApiCall(event);
		if (!summary) return undefined;

		if (allowSession || allowTurn) return undefined;

		if (!ctx.hasUI) {
			return {
				block: true,
				reason: "SerpApi call blocked (no interactive UI for confirmation)",
			};
		}

		// Serialize concurrent confirmation prompts (e.g., parallel tool calls)
		let result: { block: true; reason: string } | undefined;
		const runPrompt = async () => {
			if (allowSession || allowTurn) return;

			const choice = await ctx.ui.select(`SerpApi call requested:\n\n  ${summary}\n\nAllow?`, [
				"Allow once",
				"Allow for this turn",
				"Allow for this session",
				"Deny",
			]);

			if (choice === "Allow once") {
				return;
			}
			if (choice === "Allow for this turn") {
				allowTurn = true;
				return;
			}
			if (choice === "Allow for this session") {
				allowSession = true;
				ctx.ui.notify("SerpApi allowed for this session (/serpapi-gate reset to re-lock)", "info");
				return;
			}

			result = { block: true, reason: "SerpApi call denied by user" };
		};

		const next = promptChain.then(runPrompt, runPrompt);
		promptChain = next.then(
			() => undefined,
			() => undefined,
		);
		await next;

		return result;
	});

	pi.registerCommand("serpapi-gate", {
		description: "Check or reset SerpApi confirmation gate (usage: /serpapi-gate [reset|status])",
		handler: async (args, ctx) => {
			const cmd = (args ?? "").trim().toLowerCase();
			if (cmd === "reset") {
				resetSession();
				ctx.ui.notify("SerpApi gate reset: will prompt before next SerpApi call", "info");
				return;
			}
			const state = allowSession
				? "allowed for this session (run `/serpapi-gate reset` to re-enable prompts)"
				: "active (prompting before SerpApi calls)";
			ctx.ui.notify(`SerpApi gate: ${state}`, "info");
		},
	});
}
