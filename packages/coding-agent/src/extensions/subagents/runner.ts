/**
 * Same-process subagent runner.
 *
 * The subagent is a nested AgentSession created through the public SDK in this
 * process. It has its own context window but inherits the parent's model and
 * model registry through the tool context, so no second CLI process, shell, or
 * env-level model plumbing is involved. Its final assistant text is returned to
 * the caller; the background wrapper delivers it as a follow-up message.
 */

import type { Model } from "@earendil-works/pi-ai";
import {
	createExtensionRuntime,
	type ExtensionToolContext,
	type LoadExtensionsResult,
} from "../../core/extensions/index.ts";
import type { ResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { SessionManager } from "../../core/session-manager.ts";

/** Resource loader with no extensions, skills, prompts, themes or context files. */
function emptyResourceLoader(): ResourceLoader {
	return {
		getExtensions: (): LoadExtensionsResult => ({
			extensions: [],
			errors: [],
			runtime: createExtensionRuntime(),
		}),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

/** Run one subagent in-process; return its final assistant text. */
export async function runInProcess(
	prompt: string,
	ctx: ExtensionToolContext,
	options: { signal?: AbortSignal; model?: Model<any> } = {},
): Promise<{ text: string; error?: string; aborted: boolean }> {
	const { session } = await createAgentSession({
		cwd: ctx.cwd,
		sessionManager: SessionManager.inMemory(),
		resourceLoader: emptyResourceLoader(),
		model: options.model ?? ctx.model,
		noTools: "all",
	});

	// message_update carries partial snapshots, not deltas; message_end carries
	// the final complete assistant message. Take the last one to avoid repeats.
	let finalText = "";
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			const text = event.message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("");
			if (text) finalText = text;
		}
	});

	if (options.signal?.aborted) {
		unsubscribe();
		await session.dispose();
		return { text: "", aborted: true };
	}

	try {
		await session.prompt(prompt);
	} catch (error) {
		unsubscribe();
		await session.dispose();
		return { text: finalText, error: String(error), aborted: false };
	}
	unsubscribe();
	await session.dispose();
	return { text: finalText, aborted: false };
}
