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
		const registry = new TaskRegistry({
			onFinished: (task) => {
				// Deliver as nextTurn: queued until the current turn ends, then injected
				// at the start of the next one. followUp can be pushed further back,
				// and steer would interrupt work in progress.
				void pi.sendMessage(
					{
						customType: "subagent-result",
						content: [
							{
								type: "text",
								text: `[subagent ${task.id} ${task.status}] ${task.description}\n\n${TaskRegistry.tail(task)}`,
							},
						],
						display: true,
					},
					{ deliverAs: "nextTurn" },
				);
			},
		});
		pi.registerTool(createTaskTool(registry, options));
		registerTasksCommand(pi, registry);
	};
}

export default createSubagentsExtension();
