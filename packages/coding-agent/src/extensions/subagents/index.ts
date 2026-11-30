/**
 * The `subagents` extension: background tasks and subagents.
 *
 * Two capabilities the core CLI lacks:
 *
 * 1. The `task` tool runs a nested pi process (`pi -p "<prompt>"`) with its own
 *    context window and tools, so long or wide investigations run in parallel
 *    instead of consuming the parent's context. Foreground calls return the
 *    subagent's final text; `run_in_background` returns a task id immediately and
 *    pushes the result into the session when the process exits, so the parent
 *    agent keeps working meanwhile.
 * 2. `/tasks` lists background tasks and their logs.
 *
 * The extension is built-in and loads by default. Disable it with
 * `--no-extensions` or by naming another extension that registers `task`.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { registerTasksCommand } from "./command.ts";
import { TaskRegistry } from "./registry.ts";
import { createTaskTool } from "./tool.ts";

export interface SubagentsExtensionOptions {
	/** Default model for subagents (`provider/id`). Unset inherits the session model. */
	defaultModel?: string;
}

export function createSubagentsExtension(options: SubagentsExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		// A tool call's `model` argument can be dropped by a caller using an older
		// schema. An env-level default is reliable: set PI_SUBAGENT_MODEL before
		// launching pi and every nested run inherits it through process.env.
		const defaultModel = options.defaultModel ?? process.env.PI_SUBAGENT_MODEL;
		const registry = new TaskRegistry({
			onFinished: (task) => {
				// Deliver as a follow-up user message: it queues behind a running turn
				// (deliverAs "followUp") or starts one when the agent is idle, so a
				// finished background task always reaches the parent instead of
				// vanishing like a custom message nobody triggers.
				void pi.sendUserMessage(
					`[subagent ${task.id} ${task.status}] ${task.description}\n\n${TaskRegistry.tail(task)}`,
					{ deliverAs: "followUp" },
				);
			},
		});
		pi.registerTool(createTaskTool(registry, { ...options, defaultModel }));
		registerTasksCommand(pi, registry);
	};
}

export default createSubagentsExtension();
