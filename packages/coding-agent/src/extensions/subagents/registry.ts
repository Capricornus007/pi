/**
 * Background task registry for the `task` tool.
 *
 * A background task is a detached child process writing its combined output to a
 * log file under the agent dir. The registry keeps the record, watches for exit,
 * and reports the tail of the log as the task result. Watchers are unref'd so a
 * pending task never keeps the parent process alive.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type TaskStatus = "running" | "completed" | "failed" | "killed";

export interface TaskRecord {
	id: string;
	description: string;
	prompt: string;
	model: string | undefined;
	pid: number | undefined;
	logFile: string;
	startedAt: number;
	finishedAt: number | undefined;
	exitCode: number | null | undefined;
	status: TaskStatus;
	/** In-process tasks have no child process; their result is written to the log. */
	result?: string;
}

const TAIL_BYTES = 8000;

function agentDir(): string {
	const env = process.env.PI_AGENT_DIR?.trim();
	if (env) return env.replace(/^~/, homedir());
	return join(homedir(), ".pi", "agent");
}

export class TaskRegistry {
	private readonly tasks = new Map<string, TaskRecord>();
	private readonly procs = new Map<string, ChildProcess>();
	private readonly onFinished: (task: TaskRecord) => void;
	private seq = 0;

	constructor(options: { onFinished: (task: TaskRecord) => void }) {
		this.onFinished = options.onFinished;
	}

	private nextId(): string {
		this.seq += 1;
		return `t${Date.now().toString(36)}-${this.seq}`;
	}

	private taskDir(): string {
		const dir = join(agentDir(), "tasks");
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		return dir;
	}

	register(input: {
		description: string;
		prompt: string;
		model: string | undefined;
		child: ChildProcess;
		/** Pre-allocated id + log path, when the caller spawned first. */
		id?: string;
		logFile?: string;
	}): TaskRecord {
		const id = input.id ?? this.nextId();
		const logFile = input.logFile ?? join(this.taskDir(), `${id}.log`);
		const record: TaskRecord = {
			id,
			description: input.description,
			prompt: input.prompt,
			model: input.model,
			pid: input.child.pid,
			logFile,
			startedAt: Date.now(),
			finishedAt: undefined,
			exitCode: undefined,
			status: "running",
		};
		this.tasks.set(id, record);
		this.procs.set(id, input.child);
		input.child.on("exit", (code) => {
			record.finishedAt = Date.now();
			record.exitCode = code;
			record.status = code === 0 ? "completed" : "failed";
			this.procs.delete(id);
			this.onFinished(record);
		});
		return record;
	}

	/**
	 * Spawn a detached background task whose combined output goes to its log file.
	 * The watcher is unref'd, so a running task never keeps the parent alive.
	 */
	start(input: {
		description: string;
		prompt: string;
		model: string | undefined;
		args: string[];
		env: NodeJS.ProcessEnv;
	}): TaskRecord {
		// Spawn first, then register with the real child: register() attaches the
		// exit listener, so a placeholder without `.on()` cannot be passed.
		// The log path comes from the record, so the fd is opened after spawn with
		// a path derived the same way — use a pre-register path helper.
		const id = this.nextId();
		const logFile = join(this.taskDir(), `${id}.log`);
		const logFd = openSync(logFile, "a");
		const child = spawn(process.execPath, input.args, {
			env: input.env,
			detached: true,
			stdio: ["ignore", logFd, logFd],
		});
		child.unref();
		return this.register({
			description: input.description,
			prompt: input.prompt,
			model: input.model,
			child,
			id,
			logFile,
		});
	}

	/** Start an in-process subagent record; no child process is spawned. */
	startInProcess(input: { description: string; prompt: string; model: string | undefined }): TaskRecord {
		const id = this.nextId();
		const logFile = join(this.taskDir(), `${id}.log`);
		const record: TaskRecord = {
			id,
			description: input.description,
			prompt: input.prompt,
			model: input.model,
			pid: undefined,
			logFile,
			startedAt: Date.now(),
			finishedAt: undefined,
			exitCode: undefined,
			status: "running",
		};
		this.tasks.set(id, record);
		return record;
	}

	/** Finish an in-process task, write its result to the log, and notify the owner. */
	finishInProcess(record: TaskRecord, text: string, error: string | undefined, aborted: boolean): void {
		if (!this.tasks.has(record.id)) return;
		try {
			mkdirSync(this.taskDir(), { recursive: true });
			writeFileSync(record.logFile, `${error ? `task failed: ${error}\n` : ""}${text}\n`, "utf8");
		} catch {
			// Logging is best effort; delivery below still carries the result.
		}
		record.result = text;
		record.finishedAt = Date.now();
		record.exitCode = error ? 1 : 0;
		record.status = aborted ? "killed" : error ? "failed" : "completed";
		this.onFinished(record);
	}

	list(): TaskRecord[] {
		// `startedAt` is a millisecond clock, so two tasks registered inside one millisecond carry the same stamp and
		// their order would be arbitrary. The map's insertion order breaks the tie: the later registration is the newer
		// task, so it comes first, as it would with any real gap between the stamps.
		const records = [...this.tasks.values()];
		const order = new Map(records.map((record, at) => [record.id, at]));
		return records.sort((a, b) => b.startedAt - a.startedAt || order.get(a.id)! - order.get(b.id)!);
	}

	get(id: string): TaskRecord | undefined {
		return this.tasks.get(id);
	}

	/** Kill a running task. Returns false when it is not running. */
	kill(id: string): boolean {
		const child = this.procs.get(id);
		const record = this.tasks.get(id);
		if (!child || !record || record.status !== "running") return false;
		child.kill("SIGTERM");
		record.status = "killed";
		record.finishedAt = Date.now();
		this.procs.delete(id);
		return true;
	}

	/** Tail of a task's log, for result text and /tasks display. */
	static tail(record: TaskRecord, bytes = TAIL_BYTES): string {
		if (record.result !== undefined) return record.result;
		if (!existsSync(record.logFile)) return "";
		try {
			const buffer = readFileSync(record.logFile);
			const slice = buffer.subarray(Math.max(0, buffer.length - bytes));
			return slice.toString("utf8");
		} catch {
			return "";
		}
	}
}
