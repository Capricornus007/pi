/**
 * The `task` tool: run subagents.
 *
 * A subagent is a nested pi process (`pi -p "<prompt>"`) with its own context
 * window, tools, and model, so a long or wide investigation does not consume the
 * parent's context and several can run at once. Foreground calls block until the
 * subagents finish and return their final text; `run_in_background` returns task
 * ids immediately and each result is pushed into the session when its process
 * exits (delivered as a follow-up message, see the extension entry point).
 *
 * `tasks[]` runs a batch: several subagents under one call.
 */

import { spawn } from "node:child_process";
import { Type } from "typebox";
import { defineTool } from "../../core/extensions/types.ts";
import { t } from "../../core/i18n/index.ts";
import type { SubagentsExtensionOptions } from "./index.ts";
import type { TaskRegistry } from "./registry.ts";

/** Hard cap on nesting so a subagent cannot spawn an unbounded tree of pi processes. */
const MAX_DEPTH = 2;

/** One unit of subagent work; batch calls carry several of these. */
const taskItemSchema = Type.Object({
	prompt: Type.String({
		description:
			"What the subagent should do, in full. Include every constraint; the subagent has no access to this conversation.",
	}),
	description: Type.String({ description: "Short label (3-5 words) for tracking, e.g. 'audit repo shards'" }),
	model: Type.Optional(Type.String({ description: "Model override as provider/id. Default: the session model." })),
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
	model: Type.Optional(
		Type.String({
			description: "Model override as provider/id, e.g. 'anthropic/claude-sonnet-4'. Default: the session model.",
		}),
	),
});

interface TaskItem {
	prompt: string;
	description: string;
	model?: string;
}

/** Details carried by a task result, for logs and UI rendering. */
export interface TaskDetails {
	durationMs: number;
	taskId?: string;
	logFile?: string;
}

/** Resolve the argv that starts this same CLI, for spawning nested runs. */
function selfArgv(): { command: string; args: string[] } | undefined {
	const entry = process.argv[1];
	if (!entry) return undefined;
	return { command: process.execPath, args: [entry] };
}

/** Foreground subagent run: collect stdout, honour the caller's abort signal. */
async function runForeground(
	command: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	signal: AbortSignal | undefined,
	description: string,
): Promise<{ text: string; isError: boolean; durationMs: number }> {
	const started = Date.now();
	const chunks: Buffer[] = [];
	const stderr: Buffer[] = [];
	let aborted = false;
	const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
	const onAbort = () => {
		aborted = true;
		child.kill("SIGTERM");
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	const code = await new Promise<number | null>((resolve) => {
		child.on("exit", (exitCode) => resolve(exitCode));
		child.on("error", () => resolve(null));
	});
	signal?.removeEventListener("abort", onAbort);
	const stdout = Buffer.concat(chunks).toString("utf8").trim();
	const errText = Buffer.concat(stderr).toString("utf8").trim();
	const durationMs = Date.now() - started;
	if (aborted) return { text: "task: aborted", isError: true, durationMs };
	if (code !== 0) {
		return {
			text: `task: ${description} exited with code ${code}\n${errText || stdout}`.slice(0, 4000),
			isError: true,
			durationMs,
		};
	}
	return { text: stdout || errText, isError: false, durationMs };
}

/** Args for one subagent spawn: the CLI entrypoint, the prompt, and its model. */
function subagentArgs(self: { command: string; args: string[] }, item: TaskItem, model: string | undefined): string[] {
	const args = [...self.args, "-p", item.prompt, "--no-session"];
	const resolved = model ?? process.env.PI_SUBAGENT_MODEL;
	if (resolved) args.push("--model", resolved);
	return args;
}

export function createTaskTool(registry: TaskRegistry, options: SubagentsExtensionOptions) {
	return defineTool({
		name: "task",
		label: t("Task"),
		description: t(
			"Run a subagent: a nested pi process with its own context and tools. Use it for long or independent work (audits, repository sweeps, deep research) so the parent context stays free; run several in parallel with run_in_background, or pass tasks[] for a batch. The result is each subagent's final text.",
		),
		promptSnippet: t("Delegate a self-contained task to a subagent with its own context"),
		promptGuidelines: [
			t("Give the subagent everything it needs in `prompt`; it cannot see this conversation."),
			t("Prefer run_in_background for long work and keep going; the result arrives as a message."),
			t("Use tasks[] to run independent subagents in parallel rather than one at a time."),
		],
		parameters: taskParameters,
		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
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
			const self = selfArgv();
			if (!self) {
				return {
					content: [{ type: "text", text: "task: cannot resolve this CLI's entrypoint for a nested run" }],
					isError: true,
					details: { durationMs: 0 },
				};
			}
			// Normalize the two call shapes into one item list.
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
			const env: NodeJS.ProcessEnv = {
				...process.env,
				PI_SUBAGENT_DEPTH: String(depth + 1),
			};

			if (params.run_in_background) {
				const started = items.map((item) => {
					const model = item.model ?? options.defaultModel;
					return registry.start({
						description: item.description,
						prompt: item.prompt,
						model,
						args: subagentArgs(self, item, model),
						env,
					});
				});
				const lines = started.map((record) => `- ${record.id}: ${record.description} (log ${record.logFile})`);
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

			// Foreground: run every item, report each separately so one failure does
			// not hide the others' results.
			const reports: string[] = [];
			let failed = false;
			for (const item of items) {
				const model = item.model ?? options.defaultModel;
				const report = await runForeground(
					self.command,
					subagentArgs(self, item, model),
					env,
					signal,
					item.description,
				);
				reports.push(report.text);
				failed = failed || report.isError;
			}
			const text = reports.join("\n\n---\n\n").slice(0, 20_000);
			return { content: [{ type: "text", text }], isError: failed, details: { durationMs: 0 } };
		},
	});
}
