/**
 * The `/tasks` command: list background tasks, view a log, kill a running task.
 */

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { t } from "../../core/i18n/index.ts";
import { TaskRegistry } from "./registry.ts";

export function registerTasksCommand(pi: ExtensionAPI, registry: TaskRegistry): void {
	pi.registerCommand("tasks", {
		description: t("List background tasks and their logs"),
		handler: async (_args, ctx) => {
			const tasks = registry.list();
			if (tasks.length === 0) {
				ctx.ui.notify(t("No background tasks"), "info");
				return;
			}
			const lines = tasks.map((task) => {
				const age = Math.round((Date.now() - task.startedAt) / 1000);
				const state =
					task.status === "running"
						? `running (pid ${task.pid ?? "?"})`
						: `${task.status} (exit ${task.exitCode ?? "?"})`;
				return `${task.id}  ${state}  ${age}s  ${task.description}`;
			});
			const choice = await ctx.ui.select(t("Background tasks"), lines);
			if (!choice) return;
			const id = choice.split("  ")[0];
			const task = registry.get(id);
			if (!task) return;
			const tail = TaskRegistry.tail(task);
			const action = await ctx.ui.select(`${task.id}: ${task.description}`, [
				tail ? t("View log tail") : t("(log empty)"),
				task.status === "running" ? t("Kill task") : t("Close"),
			]);
			if (action === t("View log tail")) {
				await ctx.ui.select(task.logFile, tail.split("\n").slice(-40));
			} else if (action === t("Kill task")) {
				ctx.ui.notify(registry.kill(task.id) ? `killed ${task.id}` : `${task.id} is not running`, "info");
			}
		},
	});
}
