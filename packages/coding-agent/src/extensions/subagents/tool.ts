/**
 * The `task` tool: run subagents as in-process nested sessions.
 *
 * Each subagent is an AgentSession created through the SDK in this process,
 * with its own context window and a snapshot of the parent's model. Foreground
 * calls await the subagent and return its final text. `run_in_background` starts
 * it detached and delivers the result as a follow-up message when it finishes.
 * `tasks[]` runs a batch in parallel. No child process, shell, or model env
 * plumbing is involved.
 */

import { Type } from "typebox";
import { defineTool } from "../../core/extensions/types.ts";
import { t } from "../../core/i18n/index.ts";
import type { SubagentsExtensionOptions } from "./index.ts";
import type { TaskRecord, TaskRegistry } from "./registry.ts";
import { runInProcess } from "./runner.ts";

/** Hard cap on nesting so a subagent cannot spawn an unbounded tree of sessions. */
const MAX_DEPTH = 2;

const taskItemSchema = Type.Object({
	prompt: Type.String({
		description:
			"What the subagent should do, in full. Include every constraint; the subagent has no access to this conversation.",
	}),
	description: Type.String({ description: "Short label (3-5 words) for tracking, e.g. 'audit repo shards'" }),
});

const taskParameters = Type.Object({
	prompt: Type.Optional(
		Type.String({
			description:
				"What the subagent should do, in full. Include every constraint; the subagent has no access to this conversation.",
		}),
	),
	description: Type.Optional(Type.String({ description: "Short label (3-5 words) for tracking." })),
	tasks: Type.Optional(
		Type.Array(taskItemSchema, {
			description: "Batch of subagents to run in parallel, one entry each. Rejects duplicate descriptions.",
		}),
	),
	run_in_background: Type.Optional(
		Type.Boolean({
			description:
				"Return immediately with task ids; each result is delivered to this session when its process exits. Default false.",
		}),
	),
});

interface TaskItem {
	prompt: string;
	description: string;
}

/** Details carried by a task result, for logs and UI rendering. */
export interface TaskDetails {
	durationMs: number;
	taskId?: string;
	logFile?: string;
}

/** Register a synthetic record for an in-process background run. */
function startInProcessRecord(
	registry: TaskRegistry,
	description: string,
	prompt: string,
	model: string | undefined,
): TaskRecord {
	return registry.startInProcess({
		description,
		prompt,
		model,
	});
}

export function createTaskTool(registry: TaskRegistry, options: SubagentsExtensionOptions) {
	void options;
	return defineTool({
		name: "task",
		label: t("Task"),
		description: t(
			"Run a subagent: a nested session with its own context in this same process. Use it for long or independent work (audits, repository sweeps, deep research) so the parent context stays free; run several in parallel with run_in_background, or pass tasks[] for a batch. The result is each subagent's final text.",
		),
		promptSnippet: t("Delegate a self-contained task to a subagent with its own context"),
		promptGuidelines: [
			t("Give the subagent everything it needs in `prompt`; it cannot see this conversation."),
			t("Prefer run_in_background for long work and keep going; the result arrives as a message."),
			t("Use tasks[] to run independent subagents in parallel rather than one at a time."),
		],
		parameters: taskParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const depth = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10) || 0;
			if (depth >= MAX_DEPTH) {
				return {
					content: [
						{
							type: "text",
							text: `task: subagent depth limit ${MAX_DEPTH} reached; run this work in the current context instead`,
						},
					],
					isError: true,
					details: { durationMs: 0 },
				};
			}
			const items: TaskItem[] =
				params.tasks ??
				(params.prompt && params.description ? [{ prompt: params.prompt, description: params.description }] : []);
			if (params.tasks) {
				const labels = items.map((item) => item.description.toLowerCase());
				if (new Set(labels).size !== labels.length) {
					return {
						content: [
							{
								type: "text",
								text: "task: tasks[] has duplicate descriptions; make each unique so results map to jobs",
							},
						],
						isError: true,
						details: { durationMs: 0 },
					};
				}
			}
			if (items.length === 0) {
				return {
					content: [{ type: "text", text: "task: give prompt + description, or a tasks[] batch" }],
					isError: true,
					details: { durationMs: 0 },
				};
			}

			const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

			if (params.run_in_background) {
				const started = items.map((item) => {
					const record = startInProcessRecord(registry, item.description, item.prompt, modelLabel);
					void runInProcess(item.prompt, ctx, { signal }).then((result) => {
						registry.finishInProcess(record, result.text, result.error, result.aborted);
						const running = registry.list().filter((task) => task.status === "running").length;
						ctx.ui.setStatus(
							"subagents",
							running ? `${running} background task${running === 1 ? "" : "s"}` : undefined,
						);
					});
					return record;
				});
				const lines = started.map((record) => `- ${record.id}: ${record.description} (log ${record.logFile})`);
				ctx.ui.setStatus("subagents", `${started.length} background task${started.length === 1 ? "" : "s"}`);
				return {
					content: [
						{
							type: "text",
							text:
								started.length === 1
									? `started background task ${started[0].id}: ${started[0].description}\nlog: ${started[0].logFile}\nThe result will arrive as a message when it finishes.`
									: `started ${started.length} background tasks:\n${lines.join("\n")}\nEach result arrives as a message when it finishes.`,
						},
					],
					details: { durationMs: Date.now() - started[0].startedAt },
				};
			}

			const startedAt = Date.now();
			const reports: string[] = [];
			let failed = false;
			for (const item of items) {
				const result = await runInProcess(item.prompt, ctx, { signal });
				if (result.error || result.aborted) {
					failed = true;
					reports.push(`task: ${item.description} ${result.aborted ? "aborted" : result.error}`);
				} else {
					reports.push(result.text);
				}
			}
			return {
				content: [{ type: "text", text: reports.join("\n\n---\n\n").slice(0, 20_000) }],
				isError: failed,
				details: { durationMs: Date.now() - startedAt },
			};
		},
	});
}
