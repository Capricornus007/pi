/** Tests for the subagents extension: the task tool and its background registry. */

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext, ToolDefinition } from "../src/core/extensions/types.ts";
import { createSubagentsExtension } from "../src/extensions/subagents/index.ts";
import { type TaskRecord, TaskRegistry } from "../src/extensions/subagents/registry.ts";

// The tool now runs subagents as in-process nested sessions. Mock the runner so
// tests exercise the tool's orchestration without creating real AgentSessions.
const runnerMock = vi.hoisted(() => ({
	runInProcess: vi.fn(),
}));
vi.mock("../src/extensions/subagents/runner.ts", () => runnerMock);

const tempDirs: string[] = [];
const envBackup: Record<string, string | undefined> = {};

function newAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-subagents-"));
	tempDirs.push(dir);
	process.env.PI_AGENT_DIR = dir;
	return dir;
}

/** Fixture script used as the "nested pi" entrypoint: prints text, optionally sleeps. */
function writeFixture(dir: string): string {
	const fixture = join(dir, "fixture.mjs");
	writeFileSync(
		fixture,
		[
			'console.log("subagent ok: " + process.argv.slice(2).join(" "));',
			"if (process.env.FIXTURE_SLEEP) {",
			"  setTimeout(() => process.exit(0), Number(process.env.FIXTURE_SLEEP));",
			"}",
		].join("\n"),
	);
	return fixture;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	for (const key of Object.keys(envBackup)) {
		if (envBackup[key] === undefined) delete process.env[key];
		else process.env[key] = envBackup[key];
	}
	envBackup.PI_SUBAGENT_DEPTH = undefined;
	delete process.env.FIXTURE_SLEEP;
});

interface MockPi {
	tools: ToolDefinition[];
	messages: Array<{ content: unknown; options: unknown }>;
}

function mockPi(): MockPi {
	const pi: MockPi = { tools: [], messages: [] };
	const api = {
		registerTool: (tool: ToolDefinition) => pi.tools.push(tool),
		registerCommand: () => {},
		registerShortcut: () => {},
		registerFlag: () => {},
		sendUserMessage: async (content: unknown, options: unknown) => pi.messages.push({ content, options }),
		sendMessage: async (content: unknown, options: unknown) => pi.messages.push({ content, options }),
		ui: { setStatus: () => {} },
	};
	(createSubagentsExtension() as (api: unknown) => void)(api);
	return pi;
}

/** Narrow a content part to its text; image parts are not produced by this tool. */
function textOf(part: unknown): string {
	if (typeof part === "object" && part !== null && (part as { type?: string }).type === "text") {
		return (part as { type: "text"; text: string }).text;
	}
	throw new Error("expected a text content part");
}

function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<void> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const check = () => {
			if (fn()) return resolve();
			if (Date.now() - started > timeoutMs) return reject(new Error("timeout"));
			setTimeout(check, 25);
		};
		check();
	});
}

/** Fake child for register()-only tests: an EventEmitter with a pid, no real process. */
function fakeChild(pid = 4242): ChildProcess {
	const child = new EventEmitter() as EventEmitter & { pid: number; child: ChildProcess };
	child.pid = pid;
	return child as unknown as ChildProcess;
}

describe("TaskRegistry", () => {
	it("start() runs a detached background task and reports completion via onFinished", async () => {
		const agentDir = newAgentDir();
		const fixture = writeFixture(agentDir);
		const finished: TaskRecord[] = [];
		const registry = new TaskRegistry({ onFinished: (task) => finished.push(task) });

		const record = registry.start({
			description: "demo task",
			prompt: "do things",
			model: undefined,
			args: [fixture],
			env: { ...process.env },
		});

		expect(record.status).toBe("running");
		expect(record.logFile).toBe(join(agentDir, "tasks", `${record.id}.log`));
		expect(record.pid).toBeTypeOf("number");
		await waitFor(() => finished.length === 1);
		expect(finished[0].id).toBe(record.id);
		expect(finished[0].status).toBe("completed");
		expect(finished[0].exitCode).toBe(0);
		expect(readFileSync(record.logFile, "utf8")).toContain("subagent ok");
	});

	it("list() sorts newest first", () => {
		newAgentDir();
		const registry = new TaskRegistry({ onFinished: () => {} });
		registry.register({ description: "a", prompt: "a", model: undefined, child: fakeChild(1) });
		registry.register({ description: "b", prompt: "b", model: undefined, child: fakeChild(2) });
		const [first, second] = registry.list();
		expect(first.description).not.toBe(second.description);
		registry.get(first.id)!.startedAt = 100;
		registry.get(second.id)!.startedAt = 200;
		expect(registry.list().map((task) => task.description)).toEqual(["b", "a"]);
	});

	it("kill() terminates a running task and refuses to kill twice", async () => {
		const agentDir = newAgentDir();
		const fixture = writeFixture(agentDir);
		process.env.FIXTURE_SLEEP = "10000";
		const registry = new TaskRegistry({ onFinished: () => {} });
		const record = registry.start({
			description: "sleeper",
			prompt: "sleep",
			model: undefined,
			args: [fixture],
			env: { ...process.env },
		});

		expect(registry.kill(record.id)).toBe(true);
		expect(record.status).toBe("killed");
		expect(record.finishedAt).toBeTypeOf("number");
		expect(registry.kill(record.id)).toBe(false);
		expect(registry.kill("no-such-id")).toBe(false);
		await waitFor(() => record.finishedAt !== undefined);
	});

	it("tail() returns the last bytes of the log and empty for missing files", () => {
		const agentDir = newAgentDir();
		const record: TaskRecord = {
			id: "t-tail",
			description: "tail",
			prompt: "tail",
			model: undefined,
			pid: undefined,
			logFile: join(agentDir, "tail.log"),
			startedAt: 0,
			finishedAt: undefined,
			exitCode: undefined,
			status: "running",
		};
		expect(TaskRegistry.tail(record)).toBe("");

		writeFileSync(record.logFile, "x".repeat(100) + "END");
		expect(TaskRegistry.tail(record, 3)).toBe("END");
		expect(TaskRegistry.tail(record)).toContain("END");
	});
});

describe("task tool", () => {
	it("registers the task tool via the extension", () => {
		const pi = mockPi();
		expect(pi.tools).toHaveLength(1);
		expect(pi.tools[0].name).toBe("task");
	});

	it("rejects at the depth limit (PI_SUBAGENT_DEPTH=2)", async () => {
		newAgentDir();
		envBackup.PI_SUBAGENT_DEPTH = process.env.PI_SUBAGENT_DEPTH;
		process.env.PI_SUBAGENT_DEPTH = "2";
		const pi = mockPi();
		const result = await pi.tools[0].execute!("call-1", { prompt: "p", description: "d" }, undefined, undefined, {
			ui: { setStatus: () => {} },
		} as unknown as ExtensionToolContext);
		expect(result.isError).toBe(true);
		expect(textOf(result.content[0])).toContain("depth limit 2");
	});

	it("rejects an empty workload", async () => {
		newAgentDir();
		const pi = mockPi();
		const result = await pi.tools[0].execute!("call-1", {}, undefined, undefined, {
			ui: { setStatus: () => {} },
		} as unknown as ExtensionToolContext);
		expect(result.isError).toBe(true);
		expect(textOf(result.content[0])).toContain("prompt + description");
	});

	it("rejects duplicate descriptions in a batch", async () => {
		newAgentDir();
		const pi = mockPi();
		const result = await pi.tools[0].execute!(
			"call-1",
			{
				tasks: [
					{ prompt: "a", description: "same" },
					{ prompt: "b", description: "same" },
				],
			},
			undefined,
			undefined,
			{ ui: { setStatus: () => {} } } as unknown as ExtensionToolContext,
		);
		expect(result.isError).toBe(true);
		expect(textOf(result.content[0])).toContain("duplicate descriptions");
	});

	it("foreground execution returns the subagent text as content", async () => {
		newAgentDir();
		runnerMock.runInProcess.mockResolvedValueOnce({ text: "subagent ok: hello", aborted: false });
		const pi = mockPi();
		const result = await pi.tools[0].execute!(
			"call-1",
			{ prompt: "hello", description: "fg" },
			undefined,
			undefined,
			{ ui: { setStatus: () => {} } } as unknown as ExtensionToolContext,
		);
		expect(result.isError).toBe(false);
		expect(textOf(result.content[0])).toContain("subagent ok: hello");
	});

	it("foreground batch runs every item and joins their reports", async () => {
		newAgentDir();
		runnerMock.runInProcess
			.mockResolvedValueOnce({ text: "subagent ok: a", aborted: false })
			.mockResolvedValueOnce({ text: "subagent ok: b", aborted: false });
		const pi = mockPi();
		const result = await pi.tools[0].execute!(
			"call-1",
			{
				tasks: [
					{ prompt: "a", description: "A" },
					{ prompt: "b", description: "B" },
				],
			},
			undefined,
			undefined,
			{ ui: { setStatus: () => {} } } as unknown as ExtensionToolContext,
		);
		expect(result.isError).toBe(false);
		expect(textOf(result.content[0])).toContain("subagent ok: a");
		expect(textOf(result.content[0])).toContain("subagent ok: b");
	});

	it("background execution starts the task and delivers the result as a follow-up", async () => {
		const agentDir = newAgentDir();
		runnerMock.runInProcess.mockImplementation(async () => ({ text: "bg result", aborted: false }));
		const pi = mockPi();
		const result = await pi.tools[0].execute!(
			"call-1",
			{ prompt: "bg work", description: "bg", run_in_background: true },
			undefined,
			undefined,
			{ ui: { setStatus: () => {} } } as unknown as ExtensionToolContext,
		);
		const text = textOf(result.content[0]);
		const taskId = /started background task (\S+):/.exec(text)![1];
		const logFile = /log: (\S+)/.exec(text)![1];
		expect(logFile).toBe(join(agentDir, "tasks", `${taskId}.log`));
		// The result is delivered as a nextTurn message (first in the next turn).
		await waitFor(() => pi.messages.length === 1);
		const sent = pi.messages[0] as { content: unknown; options: { deliverAs: string } };
		expect(sent.options.deliverAs).toBe("nextTurn");
		expect(JSON.stringify(sent.content)).toContain(taskId);
		expect(JSON.stringify(sent.content)).toContain("bg result");
	});

	it("foreground execution reports runner errors as errors", async () => {
		newAgentDir();
		runnerMock.runInProcess.mockResolvedValueOnce({ text: "", error: "model failed", aborted: false });
		const pi = mockPi();
		const result = await pi.tools[0].execute!("call-1", { prompt: "p", description: "d" }, undefined, undefined, {
			ui: { setStatus: () => {} },
		} as unknown as ExtensionToolContext);
		expect(result.isError).toBe(true);
		expect(textOf(result.content[0])).toContain("model failed");
	});
});
