import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";

const STATUS_ID = "openrouter-key";
const WORK_KEY_FILE = "work-openrouter";

function sha256(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

function readWorkOpenRouterKey(): string | null {
	try {
		const raw = readFileSync(join(getAgentDir(), WORK_KEY_FILE), "utf8").trim();
		return raw.length > 0 ? raw : null;
	} catch {
		return null;
	}
}

function keysMatch(a: string, b: string): boolean {
	return timingSafeEqual(sha256(a), sha256(b));
}

async function updateStatus(
	ctx: ExtensionContext,
	model = ctx.model,
): Promise<void> {
	if (!ctx.hasUI) return;

	if (!model || model.provider !== "openrouter") {
		ctx.ui.setStatus(STATUS_ID, undefined);
		return;
	}

	const workKey = readWorkOpenRouterKey();
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	const activeKey = auth.ok ? auth.apiKey?.trim() : undefined;

	if (!activeKey) {
		ctx.ui.setStatus(STATUS_ID, undefined);
		return;
	}

	if (workKey && keysMatch(activeKey, workKey)) {
		ctx.ui.setStatus(
			STATUS_ID,
			ctx.ui.theme.fg("warning", "work-openrouter"),
		);
	} else {
		ctx.ui.setStatus(
			STATUS_ID,
			ctx.ui.theme.fg("dim", "openrouter:default"),
		);
	}
}

export default function openrouterKeyStatusExtension(pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		await updateStatus(ctx);
	});

	pi.on("model_select", async (event, ctx) => {
		await updateStatus(ctx, event.model);
	});

	pi.on("turn_start", async (_event, ctx) => {
		await updateStatus(ctx);
	});
}
