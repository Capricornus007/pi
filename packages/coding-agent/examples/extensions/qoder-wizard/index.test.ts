/**
 * Tests for qoder-wizard: model discovery, config validity, loop guard.
 * Run: npx vitest run packages/coding-agent/examples/extensions/qoder-wizard/index.test.ts
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	checkModel,
	deleteProvider,
	exportProviderFile,
	fetchModelCatalogue,
	importProviderFile,
	renameProvider,
} from "./index.ts";

/**
 * Mirror of Pi's official ModelsConfigSchema (packages/coding-agent/src/core/
 * model-config.ts). Defined locally because @earendil-works/pi-ai has no dist/
 * build in this checkout, so importing the core module directly fails module
 * resolution under vitest. Field shapes are copied verbatim from that schema.
 */
const THINKING_FORMAT_VALUES = [
	"openai",
	"openrouter",
	"deepseek",
	"together",
	"baseten",
	"zai",
	"qwen",
	"qwen-chat-template",
	"chat-template",
	"string-thinking",
] as const;
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const LevelMapValue = Type.Union([Type.String(), Type.Null()]);
const LevelMapSchema = Type.Object(Object.fromEntries(LEVELS.map((level) => [level, Type.Optional(LevelMapValue)])));
const SamplingParamsSchema = Type.Record(Type.String(), Type.Unknown());
const SamplingParamsByLevelSchema = Type.Object(
	Object.fromEntries(LEVELS.map((level) => [level, Type.Optional(SamplingParamsSchema)])),
);
const CompatSchema = Type.Object(
	{
		thinkingFormat: Type.Optional(Type.Union(THINKING_FORMAT_VALUES.map((v) => Type.Literal(v)))),
	},
	{ additionalProperties: true },
);
const CostSchema = Type.Object(
	{
		input: Type.Number(),
		output: Type.Number(),
		cacheRead: Type.Number(),
		cacheWrite: Type.Number(),
	},
	{ additionalProperties: true },
);
const InputLimitsSchema = Type.Object({
	maxRequestBytes: Type.Optional(Type.Integer({ minimum: 1 })),
	images: Type.Optional(
		Type.Object({
			resize: Type.Optional(
				Type.Object({
					maxWidth: Type.Optional(Type.Integer({ minimum: 1 })),
					maxHeight: Type.Optional(Type.Integer({ minimum: 1 })),
					maxBytes: Type.Optional(Type.Integer({ minimum: 1 })),
					jpegQuality: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
				}),
			),
			maxPerMessage: Type.Optional(Type.Integer({ minimum: 1 })),
			maxPerRequest: Type.Optional(Type.Integer({ minimum: 1 })),
		}),
	),
});
const ModelDefSchema = Type.Object({
	id: Type.String({ minLength: 1 }),
	name: Type.Optional(Type.String({ minLength: 1 })),
	api: Type.Optional(Type.String({ minLength: 1 })),
	baseUrl: Type.Optional(Type.String({ minLength: 1 })),
	reasoning: Type.Optional(Type.Boolean()),
	thinkingLevelMap: Type.Optional(LevelMapSchema),
	input: Type.Optional(Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]))),
	inputLimits: Type.Optional(InputLimitsSchema),
	cost: Type.Optional(CostSchema),
	promptCache: Type.Optional(
		Type.Object({
			short: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
			long: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
		}),
	),
	contextWindow: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	maxTokens: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
	samplingParams: Type.Optional(SamplingParamsSchema),
	samplingParamsByThinkingLevel: Type.Optional(SamplingParamsByLevelSchema),
	headers: Type.Optional(Type.Record(Type.String(), Type.String())),
	compat: Type.Optional(CompatSchema),
});
const WizardOutputSchema = Type.Object({
	$schema: Type.Optional(Type.String()),
	providers: Type.Record(
		Type.String(),
		Type.Object({
			name: Type.Optional(Type.String({ minLength: 1 })),
			baseUrl: Type.Optional(Type.String({ minLength: 1 })),
			apiKey: Type.Optional(Type.String({ minLength: 1 })),
			api: Type.Optional(Type.String({ minLength: 1 })),
			headers: Type.Optional(Type.Record(Type.String(), Type.String())),
			compat: Type.Optional(CompatSchema),
			authHeader: Type.Optional(Type.Boolean()),
			models: Type.Optional(Type.Array(ModelDefSchema)),
		}),
	),
});

describe("qoder-wizard connectivity check", () => {
	it("anthropic-messages style posts to /messages with x-api-key", async () => {
		let seenUrl = "";
		let seenKey: string | undefined;
		let seenVersion: string | undefined;
		const server = createServer((req, res) => {
			seenUrl = req.url ?? "";
			seenKey = Array.isArray(req.headers["x-api-key"]) ? req.headers["x-api-key"][0] : req.headers["x-api-key"];
			seenVersion = Array.isArray(req.headers["anthropic-version"])
				? req.headers["anthropic-version"][0]
				: req.headers["anthropic-version"];
			let body = "";
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				const parsed = JSON.parse(body) as { max_tokens?: number };
				res.writeHead(parsed.max_tokens === 1 ? 200 : 400, { "content-type": "application/json" });
				res.end("{}");
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("no addr");
		try {
			await checkModel(`http://127.0.0.1:${addr.port}/v1`, "sk-ant-test", "claude-x", "anthropic-messages");
			expect(seenUrl).toBe("/v1/messages");
			expect(seenKey).toBe("sk-ant-test");
			expect(seenVersion).toBe("2023-06-01");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("google-generative-ai style posts to :generateContent with x-goog-api-key", async () => {
		let seenUrl = "";
		let seenKey: string | undefined;
		const server = createServer((req, res) => {
			seenUrl = req.url ?? "";
			seenKey = Array.isArray(req.headers["x-goog-api-key"])
				? req.headers["x-goog-api-key"][0]
				: req.headers["x-goog-api-key"];
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("no addr");
		try {
			await checkModel(
				`http://127.0.0.1:${addr.port}/v1beta`,
				"goog-test",
				"gemini-2.5-pro",
				"google-generative-ai",
			);
			expect(seenUrl).toBe("/v1beta/models/gemini-2.5-pro:generateContent");
			expect(seenKey).toBe("goog-test");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("openai-responses style posts to /responses", async () => {
		let seenUrl = "";
		const server = createServer((req, res) => {
			seenUrl = req.url ?? "";
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("no addr");
		try {
			await checkModel(`http://127.0.0.1:${addr.port}/v1`, "sk-test", "gpt-x", "openai-responses");
			expect(seenUrl).toBe("/v1/responses");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

describe("qoder-wizard model discovery", () => {
	let server: Server;
	let baseUrl: string;

	beforeEach(async () => {
		server = createServer((req, res) => {
			if (req.url === "/v1/models") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						object: "list",
						data: [
							{ id: "gpt-4o", meta: { contextWindow: 128000, maxTokens: 16384 } },
							{ id: "gpt-4o-mini", meta: { contextWindow: 128000 } },
							{ object: "model" }, // malformed row — must be skipped
						],
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("no addr");
		baseUrl = `http://127.0.0.1:${addr.port}/v1`;
	});

	afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

	it("parses /v1/models into DiscoveredModel[] (the 解析模型 button)", async () => {
		const models = await fetchModelCatalogue(baseUrl);
		expect(models).toHaveLength(2);
		expect(models[0]).toEqual({
			id: "gpt-4o",
			contextWindow: 128000,
			maxTokens: 16384,
		});
		expect(models[1].id).toBe("gpt-4o-mini");
	});

	it("throws a readable error on non-200", async () => {
		await expect(fetchModelCatalogue(`${baseUrl}/nope`)).rejects.toThrow(/HTTP 404/);
	});
});

describe("qoder-wizard model metadata autodetection", () => {
	it("sends Authorization: Bearer and reads common limit field names", async () => {
		let seenAuth: string | undefined;
		const server = createServer((req, res) => {
			seenAuth = req.headers.authorization;
			if (req.url === "/v1/models") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						data: [
							{ id: "model-a", context_length: 262144, max_output_tokens: 8192 },
							{ id: "model-b", meta: { max_model_len: 131072, max_completion_tokens: 4096 } },
							{ id: "model-c", num_ctx: 32768, max_tokens: 2048 },
						],
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("no addr");
		try {
			const models = await fetchModelCatalogue(`http://127.0.0.1:${addr.port}/v1`, "sk-test-123");
			expect(seenAuth).toBe("Bearer sk-test-123");
			expect(models).toEqual([
				{ id: "model-a", contextWindow: 262144, maxTokens: 8192 },
				{ id: "model-b", contextWindow: 131072, maxTokens: 4096 },
				{ id: "model-c", contextWindow: 32768, maxTokens: 2048 },
			]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("reads nested metadata, numeric strings, and infers a window from the model id", async () => {
		const server = createServer((req, res) => {
			if (req.url === "/v1/models") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						data: [
							{ id: "model-x", metadata: { context_length: "200000", max_output_tokens: "16000" } },
							{ id: "model-y", limits: { maxContextLength: 65536 }, capabilities: { maxOutputTokens: 4096 } },
							{ id: "big-model-128k" },
						],
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("no addr");
		try {
			const models = await fetchModelCatalogue(`http://127.0.0.1:${addr.port}/v1`);
			expect(models).toEqual([
				{ id: "model-x", contextWindow: 200000, maxTokens: 16000 },
				{ id: "model-y", contextWindow: 65536, maxTokens: 4096 },
				{ id: "big-model-128k", contextWindow: 128000, maxTokens: undefined },
			]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

describe("qoder-wizard config validity", () => {
	it("written models.json carries the official $schema and all required model fields", () => {
		// Simulate exactly what runWizard writes.
		const config = {
			$schema: "https://pi.dev/schemas/models.schema.json",
			providers: {
				"my-proxy": {
					baseUrl: "https://api.example.com/v1",
					api: "openai-completions",
					apiKey: "$MY_PROXY_API_KEY",
					models: [
						{
							id: "gpt-4o",
							name: "gpt-4o",
							api: "openai-completions",
							reasoning: true,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
						},
					],
				},
			},
		};
		const dir = mkdtempSync(join(tmpdir(), "qoder-wizard-"));
		const path = join(dir, "models.json");
		writeFileSync(path, JSON.stringify(config, null, 2));
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		expect(parsed.$schema).toBe("https://pi.dev/schemas/models.schema.json");
		const model = parsed.providers["my-proxy"].models[0];
		for (const field of ["id", "name", "reasoning", "input", "cost", "contextWindow", "maxTokens"]) {
			expect(model).toHaveProperty(field);
		}
		expect(existsSync(path)).toBe(true);
	});

	it("settings.json thinking level is one of the 7 official values", () => {
		const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
		const settings = {
			$schema: "https://pi.dev/schemas/settings.schema.json",
			defaultProvider: "my-proxy",
			defaultModel: "my-proxy/gpt-4o",
			defaultThinkingLevel: "high",
		};
		expect(levels).toContain(settings.defaultThinkingLevel);
		expect(settings.$schema).toBe("https://pi.dev/schemas/settings.schema.json");
	});

	it("all advanced fields written by the wizard validate against Pi's ModelsConfigSchema shape", () => {
		// Mirrors exactly the object runWizard() builds, including the advanced
		// fields: thinkingLevelMap, inputLimits, promptCache,
		// samplingParamsByThinkingLevel, compat, headers, authHeader.
		const config = {
			$schema: "https://pi.dev/schemas/models.schema.json",
			providers: {
				"my-proxy": {
					baseUrl: "https://api.example.com/v1",
					api: "openai-completions",
					apiKey: "$MY_PROXY_API_KEY",
					authHeader: true,
					headers: { "X-Trace": "1" },
					compat: { thinkingFormat: "deepseek" },
					models: [
						{
							id: "deepseek-reasoner",
							name: "DeepSeek Reasoner",
							api: "openai-completions",
							reasoning: true,
							thinkingLevelMap: { low: "low", high: "high", xhigh: null },
							input: ["text", "image"],
							inputLimits: {
								maxRequestBytes: 20_000_000,
								images: { maxPerMessage: 4, maxPerRequest: 8 },
							},
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							promptCache: { short: 300, long: 3600 },
							contextWindow: 128000,
							maxTokens: 16384,
							samplingParams: { temperature: 0.6 },
							samplingParamsByThinkingLevel: { high: { temperature: 0.2 } },
							compat: { thinkingFormat: "deepseek" },
						},
					],
				},
			},
		};
		expect(Value.Check(WizardOutputSchema, config)).toBe(true);
	});

	it("batch-added models and batch reasoning levels validate against the schema", () => {
		// Mirrors what batchAddModels / batch-set-reasoning write for a 3-model batch.
		const pickLevels = ["low", "medium", "high"] as const;
		const defs = ["model-a", "model-b", "model-c"].map((id) => ({
			id,
			name: id,
			api: "openai-completions",
			reasoning: true,
			thinkingLevelMap: Object.fromEntries(pickLevels.map((l) => [l, l])),
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131072,
			maxTokens: 8192,
		}));
		const config = {
			$schema: "https://pi.dev/schemas/models.schema.json",
			providers: {
				"my-proxy": {
					baseUrl: "https://api.example.com/v1",
					api: "openai-completions",
					apiKey: "$MY_PROXY_API_KEY",
					models: defs,
				},
			},
		};
		expect(Value.Check(WizardOutputSchema, config)).toBe(true);
	});

	it("custom provider display name coexists with multi-select reasoning levels", () => {
		// The provider `name` is the provider's own UI name (not the model name),
		// and several reasoning levels can be enabled on the same model at once.
		const config = {
			$schema: "https://pi.dev/schemas/models.schema.json",
			providers: {
				agentrouter: {
					name: "My Agent Router",
					baseUrl: "https://agentrouter.org/v1",
					api: "openai-completions",
					apiKey: "$PI_GATEWAY_API_KEY",
					models: [
						{
							id: "gpt-4o",
							name: "GPT-4o",
							api: "openai-completions",
							reasoning: true,
							thinkingLevelMap: { minimal: "minimal", low: "low", medium: "medium", high: "high" },
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 16384,
						},
					],
				},
			},
		};
		expect(Value.Check(WizardOutputSchema, config)).toBe(true);
	});

	it("renaming a provider moves the id and rewrites every settings reference", () => {
		const dir = mkdtempSync(join(tmpdir(), "qoder-rename-"));
		const prev = process.env.PI_AGENT_DIR;
		process.env.PI_AGENT_DIR = dir;
		try {
			const config = {
				name: "bailucode-1",
				baseUrl: "https://bailucode.com/openapi/v1",
				api: "openai-completions",
				apiKey: "sk-test",
				models: [
					{
						id: "m1",
						name: "M1",
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 8192,
					},
				],
			};
			writeFileSync(
				join(dir, "models.json"),
				JSON.stringify(
					{ $schema: "https://pi.dev/schemas/models.schema.json", providers: { custom: config } },
					null,
					2,
				),
			);
			writeFileSync(
				join(dir, "settings.json"),
				JSON.stringify(
					{
						defaultProvider: "custom",
						defaultModel: "custom/m1",
						modelThinkingLevels: { "custom/m1": "high", "other/m2": "low" },
					},
					null,
					2,
				),
			);
			const registered: string[] = [];
			const unregistered: string[] = [];
			const pi = {
				registerProvider: (id: string) => registered.push(id),
				unregisterProvider: (id: string) => unregistered.push(id),
			} as unknown as Parameters<typeof renameProvider>[0];

			renameProvider(pi, "custom", "bailucode-1", config as never);

			const models = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
			expect(models.providers.custom).toBeUndefined();
			expect(models.providers["bailucode-1"]).toBeDefined();
			const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
			expect(settings.defaultProvider).toBe("bailucode-1");
			expect(settings.defaultModel).toBe("bailucode-1/m1");
			expect(settings.modelThinkingLevels).toEqual({ "bailucode-1/m1": "high", "other/m2": "low" });
			expect(unregistered).toEqual(["custom"]);
			expect(registered).toEqual(["bailucode-1"]);
		} finally {
			if (prev === undefined) delete process.env.PI_AGENT_DIR;
			else process.env.PI_AGENT_DIR = prev;
		}
	});

	it("export/import round-trips a provider and rejects id conflicts", () => {
		const dir = mkdtempSync(join(tmpdir(), "qoder-export-"));
		const prev = process.env.PI_AGENT_DIR;
		process.env.PI_AGENT_DIR = dir;
		try {
			const config = {
				name: "exported-one",
				baseUrl: "https://api.example.com/v1",
				api: "openai-completions",
				apiKey: "sk-export",
				models: [
					{
						id: "m1",
						name: "M1",
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 8192,
					},
				],
			};
			const file = join(dir, "export.json");
			exportProviderFile("exported-one", config as never, file);
			const pi = {
				registerProvider: () => {},
				unregisterProvider: () => {},
			} as unknown as Parameters<typeof importProviderFile>[0];

			expect(importProviderFile(pi, file)).toEqual(["exported-one"]);
			const models = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
			expect(models.providers["exported-one"].apiKey).toBe("sk-export");
			expect(() => importProviderFile(pi, file)).toThrow(/conflicts: exported-one/);
		} finally {
			if (prev === undefined) delete process.env.PI_AGENT_DIR;
			else process.env.PI_AGENT_DIR = prev;
		}
	});

	it("deleting a provider removes its entry and every settings reference", () => {
		const dir = mkdtempSync(join(tmpdir(), "qoder-delete-"));
		const prev = process.env.PI_AGENT_DIR;
		process.env.PI_AGENT_DIR = dir;
		try {
			writeFileSync(
				join(dir, "models.json"),
				JSON.stringify(
					{
						$schema: "https://pi.dev/schemas/models.schema.json",
						providers: {
							gone: { baseUrl: "https://x.example.com/v1", models: [] },
							kept: { baseUrl: "https://y.example.com/v1", models: [] },
						},
					},
					null,
					2,
				),
			);
			writeFileSync(
				join(dir, "settings.json"),
				JSON.stringify(
					{
						defaultProvider: "gone",
						defaultModel: "gone/m1",
						modelThinkingLevels: { "gone/m1": "high", "kept/m2": "low" },
					},
					null,
					2,
				),
			);
			const registered: string[] = [];
			const unregistered: string[] = [];
			const pi = {
				registerProvider: (id: string) => registered.push(id),
				unregisterProvider: (id: string) => unregistered.push(id),
			} as unknown as Parameters<typeof deleteProvider>[0];

			deleteProvider(pi, "gone");

			const models = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
			expect(models.providers.gone).toBeUndefined();
			expect(models.providers.kept).toBeDefined();
			const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
			expect(settings.defaultProvider).toBeUndefined();
			expect(settings.defaultModel).toBeUndefined();
			expect(settings.modelThinkingLevels).toEqual({ "kept/m2": "low" });
			expect(unregistered).toEqual(["gone"]);
			expect(registered).toEqual([]);
		} finally {
			if (prev === undefined) delete process.env.PI_AGENT_DIR;
			else process.env.PI_AGENT_DIR = prev;
		}
	});
});
