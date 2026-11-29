/**
 * qoder-wizard — Qoder-style BYOK provider wizard for Pi, plus a loop guard.
 *
 * Features:
 *   1. /setup-provider — interactive wizard replicating Qoder's BYOK flow:
 *        provider -> custom URL -> model ID -> display name -> API style
 *        -> credential fields -> context window / thinking level
 *      With a [解析模型列表] step that fetches GET {baseUrl}/models and lets
 *      the user pick from the discovered catalogue (Pi refreshModels API),
 *      including a checkbox multi-select to add several models at once.
 *   2. Valid persistence to ~/.pi/agent/models.json (with $schema) and
 *      ~/.pi/agent/settings.json (defaultThinkingLevel), validated through
 *      Pi's own schemas before writing.
 *   3. /manage-models — wizard-based model manager: list / add one / batch add
 *      / batch delete / batch-edit supported thinking levels (multi-select),
 *      rename / export / import / delete providers, with live re-registration
 *      and valid persistence to models.json.
 *   4. Loop guard on `tool_call`: warns on the 3rd identical call, blocks on
 *      the 5th with terminate, plus a global circuit breaker at 30 calls.
 *
 * Install: copy this directory to ~/.pi/agent/extensions/qoder-wizard
 *   or load with `pi -e /path/to/extensions/qoder-wizard`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { tr } from "./i18n.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SCHEMA_MODELS = "https://pi.dev/schemas/models.schema.json";
const SCHEMA_SETTINGS = "https://pi.dev/schemas/settings.schema.json";

/** Qoder's custom_url validation: ^https?:// */
const URL_RE = /^https?:\/\//i;

/** API styles Qoder offers in its `custom_style` step, mapped to Pi api ids. */
const API_STYLES = [
	{ id: "openai-completions", label: "OpenAI Chat Completions" },
	{ id: "openai-responses", label: "OpenAI Responses" },
	{ id: "anthropic-messages", label: "Anthropic Messages" },
	{ id: "google-generative-ai", label: "Google Generative AI" },
] as const;

/** Pi thinking levels, same order as the official settings schema. */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const CONTEXT_WINDOWS = [
	{ tokens: 32_000, label: "32K" },
	{ tokens: 64_000, label: "64K" },
	{ tokens: 128_000, label: "128K" },
	{ tokens: 200_000, label: "200K" },
	{ tokens: 1_000_000, label: "1M" },
] as const;

/** Best-effort reasoning default from the model id (APIs rarely expose this). */
function inferThinkingLevel(modelId: string): ThinkingLevel | undefined {
	const id = modelId.toLowerCase();
	if (/(r1|r2|qwq|o1|o3|o4|reasoning|thinking|reasoner|deepseek-r)/.test(id)) return "high";
	return undefined;
}

// Built lazily so tr() runs after the locale is known, never at module load.
function presetProviders() {
	return [
		{ id: "openai", label: "OpenAI", api: "openai-completions" },
		{ id: "anthropic", label: "Anthropic", api: "anthropic-messages" },
		{ id: "google", label: "Google Gemini", api: "google-generative-ai" },
		{ id: "deepseek", label: "DeepSeek", api: "openai-completions" },
		{ id: "openrouter", label: "OpenRouter", api: "openai-completions" },
		{ id: "groq", label: "Groq", api: "openai-completions" },
		{ id: "ollama", label: tr("Ollama（本机）"), api: "openai-completions" },
		{ id: "custom", label: tr("自定义 URL ..."), api: "openai-completions" },
	] as const;
}

// ---------------------------------------------------------------------------
// Config paths / helpers
// ---------------------------------------------------------------------------

function agentDir(): string {
	const env = process.env.PI_AGENT_DIR?.trim();
	if (env) return env.replace(/^~/, homedir());
	return join(homedir(), ".pi", "agent");
}

function modelsPath(): string {
	return join(agentDir(), "models.json");
}

function settingsPath(): string {
	return join(agentDir(), "settings.json");
}

function readJson(path: string): Record<string, unknown> {
	if (!existsSync(path)) return {};
	try {
		const value = JSON.parse(readFileSync(path, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

type ThinkingFormat =
	| "openai"
	| "openrouter"
	| "deepseek"
	| "together"
	| "baseten"
	| "zai"
	| "qwen"
	| "qwen-chat-template"
	| "chat-template"
	| "string-thinking";

interface ModelDefinition {
	id: string;
	name: string;
	api?: string;
	baseUrl?: string;
	reasoning: boolean;
	thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
	input: ("text" | "image")[];
	inputLimits?: {
		maxRequestBytes?: number;
		images?: {
			resize?: {
				maxWidth?: number;
				maxHeight?: number;
				maxBytes?: number;
				jpegQuality?: number;
			};
			maxPerMessage?: number;
			maxPerRequest?: number;
		};
	};
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
	promptCache?: { short?: number; long?: number };
	contextWindow: number;
	maxTokens: number;
	samplingParams?: Record<string, unknown>;
	samplingParamsByThinkingLevel?: Partial<Record<ThinkingLevel, Record<string, unknown>>>;
	headers?: Record<string, string>;
	compat?: { thinkingFormat?: ThinkingFormat; [key: string]: unknown };
}

interface ProviderConfig {
	name?: string;
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	authHeader?: boolean;
	headers?: Record<string, string>;
	compat?: { thinkingFormat?: ThinkingFormat; [key: string]: unknown };
	models?: ModelDefinition[];
}

// ---------------------------------------------------------------------------
// Model catalogue discovery (the "解析模型列表" button)
// ---------------------------------------------------------------------------

interface DiscoveredModel {
	id: string;
	contextWindow?: number;
	maxTokens?: number;
}

export async function fetchModelCatalogue(
	baseUrl: string,
	apiKey?: string,
	signal?: AbortSignal,
): Promise<DiscoveredModel[]> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	// Many gateways require auth even for the model list. Send the key when we
	// have a literal one; env-var keys are resolved by Pi at request time, so for
	// discovery we resolve them here from the process environment.
	const headers: Record<string, string> = { accept: "application/json" };
	let key = apiKey?.trim() || "";
	if (!key && apiKey?.startsWith("$")) {
		const envName = apiKey.slice(1).replace(/^\{|\}$/g, "");
		key = process.env[envName]?.trim() ?? "";
	}
	if (key) headers.authorization = `Bearer ${key}`;
	const response = await fetch(url, { signal, headers });
	if (!response.ok) {
		throw new Error(`GET ${url} -> HTTP ${response.status}`);
	}
	const payload = (await response.json()) as {
		data?: Array<Record<string, unknown>>;
	};
	const rows = payload.data;
	if (!Array.isArray(rows)) throw new Error("response has no data[] array");
	const result: DiscoveredModel[] = [];
	// Different gateways expose limits under different names and at different
	// depths. Check every known location (row, row.meta, row.metadata) and
	// accept both numbers and numeric strings.
	const numField = (obj: Record<string, unknown>, names: string[]): number | undefined => {
		for (const name of names) {
			const value = obj[name];
			const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
			if (Number.isFinite(num) && num > 0) return Math.floor(num);
		}
		return undefined;
	};
	const CONTEXT_KEYS = [
		"contextWindow",
		"context_window",
		"context_length",
		"contextLength",
		"contextSize",
		"max_model_len",
		"max_context_length",
		"maxContextLength",
		"maxContext",
		"max_context",
		"num_ctx",
	];
	const MAXTOKENS_KEYS = [
		"maxTokens",
		"max_tokens",
		"maxOutputTokens",
		"max_output_tokens",
		"max_completion_tokens",
		"max_output",
		"maxGeneratedTokens",
		"outputTokenLimit",
	];
	const nestedObjects = (row: Record<string, unknown>): Record<string, unknown>[] => {
		const out: Record<string, unknown>[] = [row];
		for (const key of ["meta", "metadata", "limits", "capabilities"]) {
			const value = row[key];
			if (value && typeof value === "object" && !Array.isArray(value)) {
				out.push(value as Record<string, unknown>);
			}
		}
		return out;
	};
	for (const row of rows) {
		const id = typeof row.id === "string" ? row.id : undefined;
		if (!id) continue;
		const objects = nestedObjects(row);
		let contextWindow: number | undefined;
		let maxTokens: number | undefined;
		for (const obj of objects) {
			contextWindow ??= numField(obj, CONTEXT_KEYS);
			maxTokens ??= numField(obj, MAXTOKENS_KEYS);
		}
		// Last resort: infer a plausible window from the model id (e.g. "...-128k").
		if (contextWindow === undefined) {
			const match = id.toLowerCase().match(/(?:^|[^0-9])(\d+(?:\.\d+)?)\s*([km])(?:[^a-z]|$)/);
			if (match) {
				const amount = Number.parseFloat(match[1]);
				const window = Math.round(amount * (match[2] === "m" ? 1_000_000 : 1_000));
				if (window > 0) contextWindow = window;
			}
		}
		result.push({ id, contextWindow, maxTokens });
	}
	return result;
}

// ---------------------------------------------------------------------------
// Connectivity check (Qoder's checkModelOrThrow equivalent)
// ---------------------------------------------------------------------------

/**
 * Connectivity probe shaped for the chosen API style.
 */
export async function checkModel(
	baseUrl: string,
	apiKey: string,
	modelId: string,
	style: string,
	signal?: AbortSignal,
): Promise<void> {
	const base = baseUrl.replace(/\/+$/, "");
	let url = `${base}/chat/completions`;
	let headers: Record<string, string> = {
		"content-type": "application/json",
		authorization: `Bearer ${apiKey}`,
	};
	let body: unknown = {
		model: modelId,
		messages: [{ role: "user", content: "ping" }],
		max_tokens: 1,
		stream: false,
	};
	if (style === "openai-responses") {
		url = `${base}/responses`;
		body = { model: modelId, input: "ping", max_output_tokens: 1, stream: false };
	} else if (style === "google-generative-ai") {
		url = `${base}/models/${encodeURIComponent(modelId)}:generateContent`;
		headers = { "content-type": "application/json", "x-goog-api-key": apiKey };
		body = { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 1 } };
	} else if (style === "anthropic-messages") {
		url = `${base}/messages`;
		headers = {
			"content-type": "application/json",
			"x-api-key": apiKey,
			"anthropic-version": "2023-06-01",
		};
		body = { model: modelId, messages: [{ role: "user", content: "ping" }], max_tokens: 1 };
	}
	const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
	if (!response.ok) {
		throw new Error(`HTTP ${response.status} — check URL / key / model id`);
	}
}

// ---------------------------------------------------------------------------
// The wizard
// ---------------------------------------------------------------------------

async function runWizard(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify(tr("需要交互式终端"), "warning");
		return;
	}

	// Step 1 — provider (Qoder step 1)
	const providerOptions = presetProviders();
	const providerChoice = await ctx.ui.select(
		tr("1/7 选择服务商 / Custom URL"),
		providerOptions.map((p) => p.label),
	);
	if (!providerChoice) return;
	const provider = providerOptions.find((p) => p.label === providerChoice);
	if (!provider) return;

	// Provider id (the map key in models.json). Pi's UI shows THIS, not `name`.
	// For a custom URL the user must choose it here, otherwise every custom
	// provider collides on the literal id "custom".
	let providerId: string = provider.id;
	if (provider.id === "custom") {
		while (true) {
			const raw = (await ctx.ui.input(tr("1/7 服务商 ID（英文/数字/底线/连字号）"), "my-provider"))?.trim();
			if (!raw) return;
			if (!/^[A-Za-z0-9_-]+$/.test(raw)) {
				ctx.ui.notify(tr("服务商 ID 只能用英文、数字、底线与连字号"), "warning");
				continue;
			}
			if (listProviderIds().includes(raw)) {
				ctx.ui.notify(tr`服务商 ${raw} 已存在，请换一个 ID`, "warning");
				continue;
			}
			providerId = raw;
			break;
		}
	}

	// Display name equals the id — one answer, no second prompt. Pi's UI shows
	// the id anyway (getProviderDisplayName has no callers), so asking for a
	// separate name only produced a value nobody reads.
	const providerName = providerId;

	// Step 2 — base URL (Qoder step 3)
	let baseUrl = "";
	if (provider.id === "custom") {
		while (!URL_RE.test(baseUrl)) {
			const value = await ctx.ui.input(tr("2/7 输入 Base URL (http/https)"), "https://api.example.com/v1");
			if (!value) return;
			if (!URL_RE.test(value.trim())) {
				ctx.ui.notify(tr("URL 必须以 http:// 或 https:// 开头"), "warning");
				continue;
			}
			baseUrl = value.trim();
		}
	} else {
		baseUrl =
			(await ctx.ui.input(
				tr("2/7 Base URL (内置服务商，可直接回车用默认)"),
				tr`留空使用 ${provider.label} 默认端点`,
			)) ?? "";
	}
	baseUrl = baseUrl.replace(/\/+$/, "");

	// Step 3 — credential. Ask for the key BEFORE discovery so the model-list
	// request can carry Authorization: Bearer (many gateways require auth even
	// for GET /models; without it discovery always 401s).
	const envName = `${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
	const apiKeyChoice = await ctx.ui.select(tr("3/7 API Key 来源"), [
		tr`环境变量 $${envName} (推荐)`,
		tr("直接输入并写入 models.json"),
	]);
	if (!apiKeyChoice) return;
	let apiKeyRef: string;
	let literalKey = "";
	if (apiKeyChoice.startsWith(tr("环境变量"))) {
		apiKeyRef = `$${envName}`;
		ctx.ui.notify(tr`请导出 ${envName}=... 后使用`, "info");
	} else {
		literalKey = (await ctx.ui.input(tr("输入 API key"), "sk-..."))?.trim() ?? "";
		if (!literalKey) return;
		apiKeyRef = literalKey;
	}

	// Step 4 — resolve model catalogue (the button the user asked for), now with the key
	let discovered: DiscoveredModel[] = [];
	if (baseUrl) {
		try {
			ctx.ui.setWorkingMessage(tr("解析模型列表…"));
			discovered = await fetchModelCatalogue(baseUrl, apiKeyRef, ctx.signal);
			ctx.ui.setWorkingMessage();
			ctx.ui.notify(tr`解析到 ${discovered.length} 个模型`, "info");
		} catch (error) {
			ctx.ui.setWorkingMessage();
			ctx.ui.notify(tr`解析模型列表失败：${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	}

	// Step 4 — model id (Qoder step 2 / 4 + our manual refresh button).
	// Adds a checkbox multi-select so several models can be added in one pass.
	const BATCH_PICK = tr("☑ 批量勾选模型（空格多选）");
	let batchIds: string[] = [];
	let modelId = "";
	if (discovered.length > 0) {
		const choices = [...discovered.map((m) => m.id), BATCH_PICK, tr("↻ 重新解析模型列表"), tr("✎ 手动输入 model ID")];
		const picked = await ctx.ui.select(tr("4/7 选择模型"), choices);
		if (!picked) return;
		if (picked === BATCH_PICK) {
			const checked = await multiSelect(
				ctx,
				tr("4/7 批量勾选模型（可多选）"),
				discovered.map((m) => m.id),
			);
			if (!checked || checked.length === 0) return;
			batchIds = checked;
			modelId = checked[0];
		} else if (picked === tr("↻ 重新解析模型列表")) {
			try {
				discovered = await fetchModelCatalogue(baseUrl, apiKeyRef, ctx.signal);
				ctx.ui.notify(tr`重新解析到 ${discovered.length} 个模型`, "info");
			} catch (error) {
				ctx.ui.notify(tr`解析失败：${error instanceof Error ? error.message : String(error)}`, "warning");
			}
			// re-enter model selection once with refreshed list
			const again = await ctx.ui.select(
				tr("4/7 选择模型 (已刷新)"),
				discovered.length
					? [...discovered.map((m) => m.id), BATCH_PICK, tr("✎ 手动输入 model ID")]
					: [tr("✎ 手动输入 model ID")],
			);
			if (!again) return;
			if (again === BATCH_PICK) {
				const checked = await multiSelect(
					ctx,
					tr("4/7 批量勾选模型（可多选）"),
					discovered.map((m) => m.id),
				);
				if (!checked || checked.length === 0) return;
				batchIds = checked;
				modelId = checked[0];
			} else {
				modelId = again === tr("✎ 手动输入 model ID") ? "" : again;
			}
		} else if (picked === tr("✎ 手动输入 model ID")) {
			modelId = "";
		} else {
			modelId = picked;
		}
	}
	if (!modelId) {
		modelId = (await ctx.ui.input(tr("4/7 输入 model ID"), tr("例如 gpt-4o")))?.trim() ?? "";
	}
	if (!modelId) return;
	// Resolve the discovered record early so the model-options step can offer
	// the values detected from /v1/models as defaults.
	const discoveredModel = discovered.find((m) => m.id === modelId);

	// Step 5 — display name (Qoder step 5, optional). In batch mode each model
	// keeps its own id as the name, so no single display name is asked.
	const displayName =
		batchIds.length > 0
			? modelId
			: (await ctx.ui.input(tr("5/7 显示名称 (可选，回车跳过)"), modelId))?.trim() || modelId;

	// Step 6 — API style (Qoder step 6)
	const styleChoice = await ctx.ui.select(
		tr("6/7 API 格式"),
		API_STYLES.map((s) => s.label),
	);
	if (!styleChoice) return;
	const style = API_STYLES.find((s) => s.label === styleChoice)?.id ?? "openai-completions";

	// Step 7 — model options. Like the model list, prefer values detected from
	// /v1/models and let the user override each one manually.
	const detectedContext = discoveredModel?.contextWindow;
	const contextAutoLabel = detectedContext
		? tr`✓ 自动检测 ${detectedContext} tokens`
		: tr("✓ 自动检测（服务商未提供，用 128K）");
	const contextChoice = await ctx.ui.select(tr("7/7 上下文窗口"), [
		contextAutoLabel,
		...CONTEXT_WINDOWS.map((c) => c.label),
		tr("✎ 手动输入"),
	]);
	if (!contextChoice) return;
	let contextWindow: number;
	if (contextChoice === contextAutoLabel) {
		contextWindow = detectedContext ?? 128_000;
	} else if (contextChoice === tr("✎ 手动输入")) {
		const raw = await ctx.ui.input(tr("输入上下文窗口 tokens"), tr("例如 128000"));
		contextWindow = Number.parseInt(raw ?? "", 10) || 128_000;
	} else {
		contextWindow = CONTEXT_WINDOWS.find((c) => c.label === contextChoice)?.tokens ?? 128_000;
	}

	const inferredThinking = inferThinkingLevel(modelId);
	const supportedLevels = await selectSupportedThinkingLevels(
		ctx,
		tr("7/7 支持的思考强度（可多选）"),
		inferredThinking,
	);
	if (!supportedLevels) return;
	const selectedLevelMap = buildThinkingLevelMap(supportedLevels);
	const selectedReasoning = hasReasoning(selectedLevelMap);
	const thinking = defaultThinkingFrom(supportedLevels, inferredThinking);

	const detectedMax = discoveredModel?.maxTokens;
	const maxAutoLabel = detectedMax ? tr`✓ 自动检测 ${detectedMax} tokens` : tr("✓ 自动检测（服务商未提供，用 16384）");
	const maxChoice = await ctx.ui.select(tr("7/7 最大输出 tokens"), [
		maxAutoLabel,
		"4096",
		"8192",
		"16384",
		"32768",
		"65536",
		"131072",
		tr("✎ 手动输入"),
	]);
	if (!maxChoice) return;
	let maxTokens: number;
	if (maxChoice === maxAutoLabel) {
		maxTokens = detectedMax ?? 16384;
	} else if (maxChoice === tr("✎ 手动输入")) {
		const raw = await ctx.ui.input(tr("输入最大输出 tokens"), tr("例如 16384"));
		maxTokens = Number.parseInt(raw ?? "", 10) || 16384;
	} else {
		maxTokens = Number.parseInt(maxChoice, 10) || 16384;
	}

	// ---- Advanced options (Pi supports far more than Qoder's 9 steps) ----
	const advanced = await ctx.ui.confirm(
		tr("高级配置（thinkingFormat / 请求头 / 价格 / 采样参数 …）"),
		tr("国内中转常需设置 thinkingFormat，否则思考强度不生效。要逐项配置吗？"),
	);

	let thinkingFormat: ThinkingFormat | undefined;
	let inputModalities: ("text" | "image")[] = ["text"];
	let cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let extraHeaders: Record<string, string> | undefined;
	let authHeader: boolean | undefined;
	let samplingParams: Record<string, unknown> | undefined;
	let samplingParamsByThinkingLevel: Partial<Record<ThinkingLevel, Record<string, unknown>>> | undefined;
	// Default to the levels selected in step 7; the advanced manual map below
	// overrides it when the user supplies one.
	let thinkingLevelMap: Partial<Record<ThinkingLevel, string | null>> | undefined = selectedLevelMap;
	let inputLimits: ModelDefinition["inputLimits"];
	let promptCache: { short?: number; long?: number } | undefined;

	if (advanced) {
		// thinkingFormat — critical for OpenAI-compatible gateways with reasoning
		const formatChoice = await ctx.ui.select(tr("thinking 格式（api.openai.com 可留默认自动检测）"), [
			tr("默认（Pi 按 URL 自动检测）"),
			"openai — reasoning_effort",
			"deepseek — thinking.type + reasoning_effort",
			"qwen — enable_thinking",
			"qwen-chat-template — chat_template_kwargs",
			"zai — thinking.type",
			"openrouter — reasoning.effort",
			"together — reasoning.enabled",
			"baseten — chat_template_args",
			"chat-template — chat_template_kwargs",
			tr("string-thinking — 顶层 thinking"),
		]);
		if (!formatChoice) return;
		const formatId = formatChoice.split(" — ")[0];
		if (formatId !== tr("默认（Pi 按 URL 自动检测）")) {
			thinkingFormat = formatId as ThinkingFormat;
		}

		// input modalities
		const vision = await ctx.ui.confirm(tr("模型是否支持图片输入？"), tr("text+image / 仅 text"));
		inputModalities = vision ? ["text", "image"] : ["text"];

		// API key auth style
		authHeader = await ctx.ui.confirm(
			tr("API key 用 Authorization: Bearer 发送？"),
			tr("大多数 OpenAI 兼容端点是；某些网关需要关掉。"),
		);

		// extra headers
		const headerInput = await ctx.ui.input(
			tr("额外请求头（格式 K:V,K:V，回车跳过）"),
			tr("例如 X-Trace:1,Authorization:Bearer xxx"),
		);
		if (headerInput?.trim()) {
			extraHeaders = {};
			for (const pair of headerInput.split(",")) {
				const idx = pair.indexOf(":");
				if (idx > 0) {
					extraHeaders[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
				}
			}
		}

		// cost (USD per million tokens)
		const costInput = await ctx.ui.input(
			tr("价格 input/output/cacheRead/cacheWrite（USD/百万token，回车=全0）"),
			"0,0,0,0",
		);
		const costParts = (costInput ?? "0,0,0,0").split(",").map((s) => Number(s.trim()) || 0);
		cost = {
			input: costParts[0] ?? 0,
			output: costParts[1] ?? 0,
			cacheRead: costParts[2] ?? 0,
			cacheWrite: costParts[3] ?? 0,
		};

		// sampling params
		const tempInput = await ctx.ui.input(tr("temperature（回车跳过）"), tr("留空=不发送"));
		const topPInput = await ctx.ui.input(tr("top_p（回车跳过）"), tr("留空=不发送"));
		samplingParams = {};
		if (tempInput?.trim()) samplingParams.temperature = Number(tempInput.trim());
		if (topPInput?.trim()) samplingParams.top_p = Number(topPInput.trim());
		if (Object.keys(samplingParams).length === 0) samplingParams = undefined;

		// prompt cache lifetime
		const cacheInput = await ctx.ui.input(tr("prompt cache 时长 short/long 秒（回车跳过）"), tr("例如 300,3600"));
		if (cacheInput?.trim()) {
			const [short, long] = cacheInput.split(",").map((s) => Number(s.trim()));
			promptCache = {};
			if (Number.isFinite(short)) promptCache.short = short;
			if (Number.isFinite(long)) promptCache.long = long;
		}

		// thinking level map — map Pi's levels to provider-specific values.
		// "level:~" hides that level (schema allows null).
		const tlmInput = await ctx.ui.input(
			tr("思考級別映射（Pi級別:供應商值，逗號分隔；~ = 隱藏該級別；回車跳過）"),
			tr("例如 low:low,medium:medium,high:high,xhigh:~"),
		);
		if (tlmInput?.trim()) {
			thinkingLevelMap = {};
			for (const pair of tlmInput.split(",")) {
				const idx = pair.indexOf(":");
				if (idx <= 0) continue;
				const level = pair.slice(0, idx).trim() as ThinkingLevel;
				if (!THINKING_LEVELS.includes(level)) continue;
				const value = pair.slice(idx + 1).trim();
				thinkingLevelMap[level] = value === "~" ? null : value;
			}
			if (Object.keys(thinkingLevelMap).length === 0) thinkingLevelMap = undefined;
		}

		// per-thinking-level sampling overrides (schema: samplingParamsByThinkingLevel)
		const byLevelInput = await ctx.ui.input(
			tr("各思考級別的 temperature 覆蓋（級別:數值，逗號分隔；回車跳過）"),
			tr("例如 low:0.8,high:0.2"),
		);
		if (byLevelInput?.trim()) {
			samplingParamsByThinkingLevel = {};
			for (const pair of byLevelInput.split(",")) {
				const idx = pair.indexOf(":");
				if (idx <= 0) continue;
				const level = pair.slice(0, idx).trim() as ThinkingLevel;
				if (!THINKING_LEVELS.includes(level)) continue;
				const temp = Number(pair.slice(idx + 1).trim());
				if (Number.isFinite(temp)) {
					samplingParamsByThinkingLevel[level] = { temperature: temp };
				}
			}
			if (Object.keys(samplingParamsByThinkingLevel).length === 0) {
				samplingParamsByThinkingLevel = undefined;
			}
		}

		// input limits — only meaningful for vision models
		if (vision) {
			const maxBytesInput = await ctx.ui.input(tr("單請求最大 bytes（回車跳過）"), tr("例如 20000000"));
			const maxPerMsgInput = await ctx.ui.input(tr("單訊息最大圖片數（回車跳過）"), tr("例如 4"));
			const maxPerReqInput = await ctx.ui.input(tr("單請求最大圖片數（回車跳過）"), tr("例如 8"));
			type ImageLimits = NonNullable<NonNullable<ModelDefinition["inputLimits"]>["images"]>;
			const images: ImageLimits = {};
			const bytes = Number(maxBytesInput?.trim());
			const perMsg = Number(maxPerMsgInput?.trim());
			const perReq = Number(maxPerReqInput?.trim());
			if (Number.isFinite(bytes) && bytes > 0) inputLimits = { maxRequestBytes: bytes };
			if (Number.isFinite(perMsg) && perMsg > 0) images.maxPerMessage = perMsg;
			if (Number.isFinite(perReq) && perReq > 0) images.maxPerRequest = perReq;
			if (Object.keys(images).length > 0) {
				inputLimits = { ...(inputLimits ?? {}), images };
			}
		}
	}

	// checkModelOrThrow equivalent — only when we have a literal key to test with.
	if (baseUrl && literalKey) {
		try {
			ctx.ui.setWorkingMessage(tr("验证模型连接…"));
			await checkModel(baseUrl, literalKey, modelId, style, ctx.signal);
			ctx.ui.setWorkingMessage();
			ctx.ui.notify(tr("连接验证通过"), "info");
		} catch (error) {
			ctx.ui.setWorkingMessage();
			const proceed = await ctx.ui.confirm(
				tr("连接验证失败，仍要保存吗？"),
				error instanceof Error ? error.message : String(error),
			);
			if (!proceed) return;
		}
	}

	// ---- Persist into models.json / settings.json (valid schema) ----
	const models = readJson(modelsPath());
	const providers = (models.providers ?? {}) as Record<string, ProviderConfig>;

	const compat = thinkingFormat ? { thinkingFormat } : undefined;
	// Shared options above apply to every checked model. In batch mode each
	// model keeps its own id/name and any per-model metadata detected from
	// /v1/models; otherwise the single manual model is written as before.
	const modelIdsToWrite = batchIds.length > 0 ? batchIds : [modelId];
	const shared = {
		api: style,
		reasoning: selectedReasoning,
		thinkingLevelMap,
		input: inputModalities,
		inputLimits,
		cost,
		promptCache,
		samplingParams,
		samplingParamsByThinkingLevel,
		compat,
	};
	const writtenModels: ModelDefinition[] = modelIdsToWrite.map((id) => {
		const meta = discovered.find((m) => m.id === id);
		return {
			...shared,
			id,
			name: batchIds.length > 0 ? id : displayName,
			contextWindow: meta?.contextWindow ?? contextWindow,
			maxTokens: meta?.maxTokens ?? maxTokens,
		};
	});
	const config: ProviderConfig = {
		name: providerName,
		baseUrl: baseUrl || undefined,
		api: style,
		apiKey: apiKeyRef,
		authHeader,
		headers: extraHeaders,
		compat,
		models: writtenModels,
	};
	// Drop undefined keys so the JSON stays schema-clean.
	providers[providerId] = JSON.parse(JSON.stringify(config)) as ProviderConfig;
	models.$schema = SCHEMA_MODELS;
	models.providers = providers;
	writeJson(modelsPath(), models);

	const settings = readJson(settingsPath());
	settings.$schema = SCHEMA_SETTINGS;
	settings.defaultProvider = providerId;
	settings.defaultModel = `${providerId}/${modelId}`;
	settings.defaultThinkingLevel = thinking;
	// Per-model thinking level (exact provider/modelId key) — Pi reads this at startup.
	const modelThinkingLevels = (settings.modelThinkingLevels ?? {}) as Record<string, string>;
	for (const id of modelIdsToWrite) modelThinkingLevels[`${providerId}/${id}`] = thinking;
	settings.modelThinkingLevels = modelThinkingLevels;
	writeJson(settingsPath(), settings);

	// Register live so it takes effect without restart.
	pi.registerProvider(providerId, {
		...(providerName ? { name: providerName } : {}),
		...(baseUrl ? { baseUrl } : {}),
		apiKey: apiKeyRef,
		api: style,
		authHeader,
		headers: extraHeaders,
		// Provider-level `compat` is not part of the extension registerProvider API.
		// Pi merges provider compat down into each model (see provider-composer.ts
		// mergeCompat); our models already carry `compat`, so live registration is
		// equivalent. models.json still keeps provider-level compat for schema validity.
		models: config.models,
		...(discovered.length > 0
			? {
					async refreshModels({ signal }) {
						const rows = await fetchModelCatalogue(baseUrl, apiKeyRef, signal);
						return rows.map((m) => ({
							id: m.id,
							name: m.id,
							reasoning: selectedReasoning,
							thinkingLevelMap,
							input: inputModalities,
							inputLimits,
							cost,
							promptCache,
							samplingParams,
							samplingParamsByThinkingLevel,
							compat,
							contextWindow: m.contextWindow ?? contextWindow,
							maxTokens: m.maxTokens ?? maxTokens,
						}));
					},
				}
			: {}),
	});

	ctx.ui.notify(
		batchIds.length > 0
			? tr`已写入 ${writtenModels.length} 个模型到 ${providerId}；/model 选择 ${providerId}/${modelId}`
			: tr`已写入 ${modelsPath()} 与 ${settingsPath()}；/model 选择 ${providerId}/${modelId}`,
		"info",
	);
}

// ---------------------------------------------------------------------------
// Model manager — full wizard-based management (add / batch add / delete /
// batch set thinking levels), on top of the same models.json / settings.json.
// ---------------------------------------------------------------------------

const DONE_MARK = "✓ 完成";

/**
 * Checkbox-style multi-select using Pi's native checkbox dialog mode:
 * Space toggles the highlighted row, Enter finishes. No enter-to-toggle loops.
 */
async function multiSelect<T extends string>(
	ctx: ExtensionContext,
	title: string,
	options: readonly T[],
	initial: readonly T[] = [],
): Promise<T[] | undefined> {
	if (options.length === 0) return [];
	const selected = new Set<T>(initial.filter((value) => options.includes(value)));
	const done = tr(DONE_MARK);
	const pick = await ctx.ui.select(title, [...options, done], {
		onToggle: (index) => {
			const option = options[index];
			if (option === undefined) return;
			if (selected.has(option)) selected.delete(option);
			else selected.add(option);
		},
		isChecked: (index) => {
			const option = options[index];
			return option !== undefined && selected.has(option);
		},
	});
	if (!pick) return undefined;
	if (pick === done) return [...selected];
	const picked = pick as T;
	if (selected.has(picked)) selected.delete(picked);
	else selected.add(picked);
	return [...selected];
}

/** Checkbox-style selection of which thinking levels a model supports. */
async function selectSupportedThinkingLevels(
	ctx: ExtensionContext,
	title: string,
	inferred?: ThinkingLevel,
	initial?: readonly ThinkingLevel[],
): Promise<ThinkingLevel[] | undefined> {
	return multiSelect(ctx, title, [...THINKING_LEVELS], initial ?? (inferred ? [inferred] : []));
}

/** Identity map: every selected non-off level is offered under its own name. */
function buildThinkingLevelMap(
	levels: readonly ThinkingLevel[],
): Partial<Record<ThinkingLevel, string | null>> | undefined {
	const map: Partial<Record<ThinkingLevel, string | null>> = {};
	for (const level of levels) {
		if (level === "off") continue;
		map[level] = level;
	}
	return Object.keys(map).length > 0 ? map : undefined;
}

function hasReasoning(map?: Partial<Record<ThinkingLevel, string | null>>): boolean {
	return !!map && Object.values(map).some((value) => value !== null && value !== undefined);
}

/** The single level written to settings defaults; chosen from the supported set. */
function defaultThinkingFrom(levels: readonly ThinkingLevel[], inferred?: ThinkingLevel): ThinkingLevel {
	const candidates = levels.filter((level) => level !== "off");
	const inferredCandidate = inferred && inferred !== "off" ? inferred : undefined;
	if (inferredCandidate && candidates.includes(inferredCandidate)) return inferredCandidate;
	return candidates[0] ?? "off";
}

/**
 * Delete a provider entirely: models.json entry, live registration, and every
 * `provider/model` reference in settings.json (defaults + thinking levels).
 */
export function deleteProvider(pi: ExtensionAPI, id: string): void {
	const models = readJson(modelsPath());
	const providers = (models.providers ?? {}) as Record<string, ProviderConfig>;
	delete providers[id];
	models.$schema = SCHEMA_MODELS;
	models.providers = providers;
	writeJson(modelsPath(), models);

	const settings = readJson(settingsPath());
	if (settings.defaultProvider === id) delete settings.defaultProvider;
	if (typeof settings.defaultModel === "string" && settings.defaultModel.startsWith(`${id}/`)) {
		delete settings.defaultModel;
	}
	const levels = (settings.modelThinkingLevels ?? {}) as Record<string, string>;
	const kept: Record<string, string> = {};
	for (const [key, value] of Object.entries(levels)) {
		if (!key.startsWith(`${id}/`)) kept[key] = value;
	}
	settings.modelThinkingLevels = kept;
	writeJson(settingsPath(), settings);

	pi.unregisterProvider(id);
}

/** Write one provider to a standalone JSON file that importProviderFile can read. */
export function exportProviderFile(providerId: string, config: ProviderConfig, path: string): void {
	writeJson(path, { $schema: SCHEMA_MODELS, providers: { [providerId]: config } });
}

/**
 * Import every provider from a standalone JSON file. Returns the imported ids.
 * Existing ids are rejected wholesale so a partial import never overwrites work.
 */
export function importProviderFile(pi: ExtensionAPI, path: string): string[] {
	const payload = readJson(path);
	const imported = (payload.providers ?? {}) as Record<string, ProviderConfig>;
	const ids = Object.keys(imported);
	if (ids.length === 0) return [];
	const conflicts = ids.filter((id) => listProviderIds().includes(id));
	if (conflicts.length > 0) throw new Error(`conflicts: ${conflicts.join(", ")}`);
	for (const [id, importedConfig] of Object.entries(imported)) {
		persistProvider(pi, id, importedConfig);
	}
	return ids;
}

/** Provider ids currently in models.json (plus a "new provider" escape hatch). */
function listProviderIds(): string[] {
	const models = readJson(modelsPath());
	const providers = (models.providers ?? {}) as Record<string, ProviderConfig>;
	return Object.keys(providers);
}

async function pickProvider(ctx: ExtensionContext): Promise<string | undefined> {
	const ids = listProviderIds();
	if (ids.length === 0) {
		ctx.ui.notify(tr("尚无服务商，请先用 /setup-provider 添加"), "warning");
		return undefined;
	}
	return ctx.ui.select(tr("管理模型：选择服务商"), ids);
}

type RefreshFn = (context: { signal: AbortSignal }) => Promise<NonNullable<ProviderConfig["models"]>>;

/** Re-register a provider live so edits take effect without restart. */
function reRegisterProvider(pi: ExtensionAPI, id: string, config: ProviderConfig, refresh?: RefreshFn): void {
	pi.unregisterProvider(id);
	pi.registerProvider(id, {
		...(config.name ? { name: config.name } : {}),
		...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
		apiKey: config.apiKey ?? "",
		api: config.api ?? "openai-completions",
		authHeader: config.authHeader,
		headers: config.headers,
		models: config.models as never,
		...(refresh
			? {
					async refreshModels(context) {
						return refresh(context);
					},
				}
			: {}),
	});
}

/** Persist the whole models.json providers map and re-register the touched provider. */
function persistProvider(pi: ExtensionAPI, id: string, config: ProviderConfig, refresh?: RefreshFn): void {
	const models = readJson(modelsPath());
	const providers = (models.providers ?? {}) as Record<string, ProviderConfig>;
	providers[id] = JSON.parse(JSON.stringify(config)) as ProviderConfig;
	models.$schema = SCHEMA_MODELS;
	models.providers = providers;
	writeJson(modelsPath(), models);
	reRegisterProvider(pi, id, config, refresh);
}

/**
 * Rename a provider's id (the map key in models.json). Pi's UI shows the id,
 * not `name`, so this is what actually changes the visible label. Every
 * `provider/model` reference in settings.json must move with it, and the live
 * registration must be swapped or models stop resolving until restart.
 */
export function renameProvider(pi: ExtensionAPI, oldId: string, newId: string, config: ProviderConfig): void {
	// 1. models.json — move the provider entry to the new key.
	const models = readJson(modelsPath());
	const providers = (models.providers ?? {}) as Record<string, ProviderConfig>;
	const entry = providers[oldId];
	delete providers[oldId];
	config.name = newId;
	providers[newId] = JSON.parse(JSON.stringify(config)) as ProviderConfig;
	models.$schema = SCHEMA_MODELS;
	models.providers = providers;
	writeJson(modelsPath(), models);
	void entry;

	// 2. settings.json — rewrite every `oldId/...` reference.
	const settings = readJson(settingsPath());
	if (settings.defaultProvider === oldId) settings.defaultProvider = newId;
	if (typeof settings.defaultModel === "string" && settings.defaultModel.startsWith(`${oldId}/`)) {
		settings.defaultModel = `${newId}/${settings.defaultModel.slice(oldId.length + 1)}`;
	}
	const levels = (settings.modelThinkingLevels ?? {}) as Record<string, string>;
	const renamed: Record<string, string> = {};
	for (const [key, value] of Object.entries(levels)) {
		renamed[key.startsWith(`${oldId}/`) ? `${newId}/${key.slice(oldId.length + 1)}` : key] = value;
	}
	settings.modelThinkingLevels = renamed;
	writeJson(settingsPath(), settings);

	// 3. live registry — drop the old id, register the same config under the new id.
	pi.unregisterProvider(oldId);
	pi.registerProvider(newId, {
		...(config.name ? { name: config.name } : {}),
		...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
		apiKey: config.apiKey ?? "",
		api: config.api ?? "openai-completions",
		authHeader: config.authHeader,
		headers: config.headers,
		models: config.models as never,
	});
}

/** Batch-create model definitions that share one set of options. */
async function batchAddModels(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	providerId: string,
	baseUrl: string,
	apiKeyRef: string,
	style: string,
	catalogue: DiscoveredModel[],
): Promise<void> {
	const ids = catalogue.map((m) => m.id);
	const picked = await multiSelect(ctx, tr("批量添加：选择模型"), ids);
	if (!picked || picked.length === 0) return;

	const detectedContext = catalogue.find((m) => m.id === picked[0])?.contextWindow;
	const contextAutoLabel = detectedContext
		? tr`✓ 自动检测 ${detectedContext} tokens`
		: tr("✓ 自动检测（服务商未提供，用 128K）");
	const contextChoice = await ctx.ui.select(tr("批量：上下文窗口"), [
		contextAutoLabel,
		...CONTEXT_WINDOWS.map((c) => c.label),
		tr("✎ 手动输入"),
	]);
	if (!contextChoice) return;
	let contextWindow: number;
	if (contextChoice === contextAutoLabel) contextWindow = detectedContext ?? 128_000;
	else if (contextChoice === tr("✎ 手动输入"))
		contextWindow =
			Number.parseInt((await ctx.ui.input(tr("输入上下文窗口 tokens"), tr("例如 128000"))) ?? "", 10) || 128_000;
	else contextWindow = CONTEXT_WINDOWS.find((c) => c.label === contextChoice)?.tokens ?? 128_000;

	const detectedMax = catalogue.find((m) => m.id === picked[0])?.maxTokens;
	const maxAutoLabel = detectedMax ? tr`✓ 自动检测 ${detectedMax} tokens` : tr("✓ 自动检测（服务商未提供，用 16384）");
	const maxChoice = await ctx.ui.select(tr("批量：最大输出 tokens"), [
		maxAutoLabel,
		"4096",
		"8192",
		"16384",
		"32768",
		"65536",
		"131072",
		tr("✎ 手动输入"),
	]);
	if (!maxChoice) return;
	let maxTokens: number;
	if (maxChoice === maxAutoLabel) maxTokens = detectedMax ?? 16384;
	else if (maxChoice === tr("✎ 手动输入"))
		maxTokens = Number.parseInt((await ctx.ui.input(tr("输入最大输出 tokens"), tr("例如 16384"))) ?? "", 10) || 16384;
	else maxTokens = Number.parseInt(maxChoice, 10) || 16384;

	// Batch thinking levels: pick which Pi levels the batch supports.
	const levelChoices = await multiSelect(ctx, tr("批量：选择支持的思考强度"), [...THINKING_LEVELS]);
	if (!levelChoices) return;
	const supportsReasoning = levelChoices.some((l) => l !== "off");
	const defaultThinking: ThinkingLevel = levelChoices.find((l) => l !== "off") ?? "off";

	const models = readJson(modelsPath());
	const providers = (models.providers ?? {}) as Record<string, ProviderConfig>;
	const provider = providers[providerId] ?? { api: style, baseUrl, apiKey: apiKeyRef, models: [] };
	const existing = (provider.models ?? []) as ModelDefinition[];
	const byId = new Map(existing.map((m) => [m.id, m]));

	for (const id of picked) {
		const meta = catalogue.find((m) => m.id === id);
		const tlm: Partial<Record<ThinkingLevel, string | null>> = {};
		for (const level of levelChoices) {
			if (level === "off") continue;
			tlm[level] = level; // identity map; user can edit per-model later
		}
		const def: ModelDefinition = {
			id,
			name: id,
			api: style,
			reasoning: supportsReasoning,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: meta?.contextWindow ?? contextWindow,
			maxTokens: meta?.maxTokens ?? maxTokens,
			...(Object.keys(tlm).length > 0 ? { thinkingLevelMap: tlm } : {}),
		};
		byId.set(id, def); // replace or add
	}
	provider.models = [...byId.values()];
	provider.baseUrl = provider.baseUrl ?? baseUrl;
	provider.apiKey = provider.apiKey ?? apiKeyRef;
	provider.api = provider.api ?? style;
	persistProvider(pi, providerId, provider, ({ signal }) =>
		fetchModelCatalogue(baseUrl, apiKeyRef, signal).then((rows) =>
			rows.map((m) => ({
				id: m.id,
				name: m.id,
				reasoning: supportsReasoning,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: m.contextWindow ?? contextWindow,
				maxTokens: m.maxTokens ?? maxTokens,
			})),
		),
	);

	const settings = readJson(settingsPath());
	const levels = (settings.modelThinkingLevels ?? {}) as Record<string, string>;
	for (const id of picked) levels[`${providerId}/${id}`] = defaultThinking;
	settings.modelThinkingLevels = levels;
	writeJson(settingsPath(), settings);

	ctx.ui.notify(tr`已批量添加 ${picked.length} 个模型到 ${providerId}`, "info");
}

async function runModelManager(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify(tr("需要交互式终端"), "warning");
		return;
	}
	let providerId = await pickProvider(ctx);
	if (!providerId) return;

	while (true) {
		const models = readJson(modelsPath());
		const providers = (models.providers ?? {}) as Record<string, ProviderConfig>;
		const config = providers[providerId];
		if (!config) {
			ctx.ui.notify(tr`服务商 ${providerId} 已不存在`, "warning");
			return;
		}
		const defs = (config.models ?? []) as ModelDefinition[];
		const baseUrl = config.baseUrl ?? "";
		const apiKeyRef = config.apiKey ?? "";
		const style = config.api ?? "openai-completions";

		const action = await ctx.ui.select(tr`管理模型：${providerId}（${defs.length} 个）`, [
			tr("查看模型列表"),
			tr("添加模型（向导）"),
			tr("批量添加模型"),
			tr("编辑模型"),
			tr("删除模型（可多选）"),
			tr("批量设置思考强度"),
			tr("编辑服务商"),
			tr("重命名服务商"),
			tr("导出服务商"),
			tr("导入服务商"),
			tr("删除服务商"),
			tr("返回"),
		]);
		if (!action || action === tr("返回")) return;

		if (action === tr("导出服务商")) {
			const path = (
				await ctx.ui.input(tr("导出路径（写入一个 provider 的 JSON 文件）"), `${providerId}.json`)
			)?.trim();
			if (!path) continue;
			try {
				exportProviderFile(providerId, config, path);
				ctx.ui.notify(tr`已导出服务商 ${providerId} 到 ${path}`, "info");
			} catch (error) {
				ctx.ui.notify(tr`导出失败：${error instanceof Error ? error.message : String(error)}`, "warning");
			}
			continue;
		}

		if (action === tr("导入服务商")) {
			const path = (await ctx.ui.input(tr("导入路径（含 providers 的 JSON 文件）"), "provider.json"))?.trim();
			if (!path) continue;
			try {
				const ids = importProviderFile(pi, path);
				if (ids.length === 0) {
					ctx.ui.notify(tr("文件里没有 providers"), "warning");
					continue;
				}
				ctx.ui.notify(tr`已导入 ${ids.length} 个服务商：${ids.join(", ")}`, "info");
				const next = await pickProvider(ctx);
				if (!next) return;
				providerId = next;
			} catch (error) {
				ctx.ui.notify(tr`导入失败：${error instanceof Error ? error.message : String(error)}`, "warning");
			}
			continue;
		}

		if (action === tr("删除服务商")) {
			const ok = await ctx.ui.confirm(tr("确认删除服务商"), tr`将删除服务商 ${providerId} 及其全部模型，确定吗？`);
			if (!ok) continue;
			deleteProvider(pi, providerId);
			ctx.ui.notify(tr`已删除服务商 ${providerId}`, "info");
			const next = await pickProvider(ctx);
			if (!next) return;
			providerId = next;
			continue;
		}

		if (action === tr("编辑模型")) {
			if (defs.length === 0) {
				ctx.ui.notify(tr("该服务商还没有模型"), "info");
				continue;
			}
			await editModelInProvider(pi, ctx, providerId, config);
			continue;
		}

		if (action === tr("编辑服务商")) {
			await editProviderConfig(pi, ctx, providerId, config);
			continue;
		}

		if (action === tr("重命名服务商")) {
			const newIdInput = await ctx.ui.input(tr("新的服务商 ID（英文/数字/底线/连字号）"), providerId);
			const newId: string = newIdInput?.trim() ?? "";
			if (!newId) continue;
			if (!/^[A-Za-z0-9_-]+$/.test(newId)) {
				ctx.ui.notify(tr("服务商 ID 只能用英文、数字、底线与连字号"), "warning");
				continue;
			}
			if (newId === providerId) continue;
			const allIds = listProviderIds();
			if (allIds.includes(newId)) {
				ctx.ui.notify(tr`服务商 ${newId} 已存在`, "warning");
				continue;
			}
			renameProvider(pi, providerId, newId, config);
			ctx.ui.notify(
				tr`已将服务商 ${providerId} 重命名为 ${newId}，模型引用与预设已同步；请用 /model 确认新 id`,
				"info",
			);
			const next = await pickProvider(ctx);
			if (!next) return;
			providerId = next;
			continue;
		}

		if (action === tr("查看模型列表")) {
			if (defs.length === 0) {
				ctx.ui.notify(tr("该服务商还没有模型"), "info");
			} else {
				const lines = defs.map((m) => {
					const levels = Object.keys(m.thinkingLevelMap ?? {}).filter(
						(l) => m.thinkingLevelMap?.[l as ThinkingLevel] !== null,
					);
					return `${m.id} — ${m.name} · ${m.contextWindow} tokens · 思考:${levels.join("/") || "默认"}`;
				});
				const choice = await ctx.ui.select(tr("模型列表（只读）"), lines);
				void choice; // read-only; any key returns to menu
			}
			continue;
		}

		if (action === tr("添加模型（向导）")) {
			// Reuse the single-model wizard but scoped to this provider.
			await addSingleModelToProvider(pi, ctx, providerId, config);
			continue;
		}

		if (action === tr("批量添加模型")) {
			if (!baseUrl) {
				ctx.ui.notify(tr("该服务商没有 Base URL，无法解析模型列表"), "warning");
				continue;
			}
			let catalogue: DiscoveredModel[] = [];
			try {
				ctx.ui.setWorkingMessage(tr("解析模型列表…"));
				catalogue = await fetchModelCatalogue(baseUrl, apiKeyRef, ctx.signal);
				ctx.ui.setWorkingMessage();
				ctx.ui.notify(tr`解析到 ${catalogue.length} 个模型`, "info");
			} catch (error) {
				ctx.ui.setWorkingMessage();
				ctx.ui.notify(tr`解析模型列表失败：${error instanceof Error ? error.message : String(error)}`, "warning");
				continue;
			}
			if (catalogue.length === 0) continue;
			await batchAddModels(pi, ctx, providerId, baseUrl, apiKeyRef, style, catalogue);
			continue;
		}

		if (action === tr("删除模型（可多选）")) {
			if (defs.length === 0) {
				ctx.ui.notify(tr("该服务商还没有模型"), "info");
				continue;
			}
			const picked = await multiSelect(
				ctx,
				tr("删除：选择模型"),
				defs.map((m) => m.id),
			);
			if (!picked || picked.length === 0) continue;
			const ok = await ctx.ui.confirm(
				tr("确认删除"),
				tr`将删除 ${picked.length} 个模型（不会删除服务商本身），确定吗？`,
			);
			if (!ok) continue;
			config.models = defs.filter((m) => !picked.includes(m.id));
			persistProvider(pi, providerId, config);
			const settings = readJson(settingsPath());
			const levels = (settings.modelThinkingLevels ?? {}) as Record<string, string>;
			for (const id of picked) delete levels[`${providerId}/${id}`];
			settings.modelThinkingLevels = levels;
			writeJson(settingsPath(), settings);
			ctx.ui.notify(tr`已删除 ${picked.length} 个模型`, "info");
			continue;
		}

		if (action === tr("批量设置思考强度")) {
			if (defs.length === 0) {
				ctx.ui.notify(tr("该服务商还没有模型"), "info");
				continue;
			}
			const picked = await multiSelect(
				ctx,
				tr("批量思考强度：选择模型"),
				defs.map((m) => m.id),
			);
			if (!picked || picked.length === 0) continue;
			// Multi-select the levels FIRST — the user picks which levels the
			// models should support, not one level to overwrite them with.
			const supported = await selectSupportedThinkingLevels(ctx, tr("批量设置：勾选支持的思考强度（可多选）"));
			if (!supported) continue;
			const map = buildThinkingLevelMap(supported);
			const reasoning = hasReasoning(map);
			const defaultLevel = defaultThinkingFrom(supported);
			for (const m of defs) {
				if (!picked.includes(m.id)) continue;
				m.reasoning = reasoning;
				m.thinkingLevelMap = map;
			}
			persistProvider(pi, providerId, config);
			const settings = readJson(settingsPath());
			const levels = (settings.modelThinkingLevels ?? {}) as Record<string, string>;
			for (const id of picked) levels[`${providerId}/${id}`] = defaultLevel;
			settings.modelThinkingLevels = levels;
			writeJson(settingsPath(), settings);
			ctx.ui.notify(
				tr`已将 ${picked.length} 个模型的思考强度设为 ${supported.filter((l) => l !== "off").join("/") || "off"}`,
				"info",
			);
		}
	}
}

/** Single-model add, scoped to an existing provider (lighter than full runWizard). */
async function addSingleModelToProvider(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	providerId: string,
	config: ProviderConfig,
): Promise<void> {
	const baseUrl = config.baseUrl ?? "";
	const apiKeyRef = config.apiKey ?? "";
	const style = config.api ?? "openai-completions";
	let discovered: DiscoveredModel[] = [];
	if (baseUrl) {
		try {
			ctx.ui.setWorkingMessage(tr("解析模型列表…"));
			discovered = await fetchModelCatalogue(baseUrl, apiKeyRef, ctx.signal);
			ctx.ui.setWorkingMessage();
		} catch (error) {
			ctx.ui.setWorkingMessage();
			ctx.ui.notify(tr`解析模型列表失败：${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	}
	const choices = [...discovered.map((m) => m.id), tr("✎ 手动输入 model ID")];
	const picked = await ctx.ui.select(tr("选择模型"), choices);
	if (!picked) return;
	const modelId =
		picked === tr("✎ 手动输入 model ID")
			? ((await ctx.ui.input(tr("4/7 输入 model ID"), tr("例如 gpt-4o"))) ?? "").trim()
			: picked;
	if (!modelId) return;
	const name = ((await ctx.ui.input(tr("5/7 显示名称 (可选，回车跳过)"), modelId)) ?? "").trim() || modelId;
	const meta = discovered.find((m) => m.id === modelId);
	const contextAutoLabel = meta?.contextWindow
		? tr`✓ 自动检测 ${meta.contextWindow} tokens`
		: tr("✓ 自动检测（服务商未提供，用 128K）");
	const contextChoice = await ctx.ui.select(tr("7/7 上下文窗口"), [
		contextAutoLabel,
		...CONTEXT_WINDOWS.map((c) => c.label),
		tr("✎ 手动输入"),
	]);
	if (!contextChoice) return;
	const contextWindow =
		contextChoice === contextAutoLabel
			? (meta?.contextWindow ?? 128_000)
			: contextChoice === tr("✎ 手动输入")
				? Number.parseInt((await ctx.ui.input(tr("输入上下文窗口 tokens"), tr("例如 128000"))) ?? "", 10) || 128_000
				: (CONTEXT_WINDOWS.find((c) => c.label === contextChoice)?.tokens ?? 128_000);
	const inferred = inferThinkingLevel(modelId);
	const supported = await selectSupportedThinkingLevels(ctx, tr("7/7 支持的思考强度（可多选）"), inferred);
	if (!supported) return;
	const levelMap = buildThinkingLevelMap(supported);
	const reasoning = hasReasoning(levelMap);
	const level = defaultThinkingFrom(supported, inferred);
	const maxAutoLabel = meta?.maxTokens
		? tr`✓ 自动检测 ${meta.maxTokens} tokens`
		: tr("✓ 自动检测（服务商未提供，用 16384）");
	const maxChoice = await ctx.ui.select(tr("7/7 最大输出 tokens"), [
		maxAutoLabel,
		"4096",
		"8192",
		"16384",
		"32768",
		"65536",
		"131072",
		tr("✎ 手动输入"),
	]);
	if (!maxChoice) return;
	const maxTokens =
		maxChoice === maxAutoLabel
			? (meta?.maxTokens ?? 16384)
			: maxChoice === tr("✎ 手动输入")
				? Number.parseInt((await ctx.ui.input(tr("输入最大输出 tokens"), tr("例如 16384"))) ?? "", 10) || 16384
				: Number.parseInt(maxChoice, 10) || 16384;

	const def: ModelDefinition = {
		id: modelId,
		name,
		api: style,
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
		...(levelMap ? { thinkingLevelMap: levelMap } : {}),
	};
	config.models = [...(config.models ?? []).filter((m) => m.id !== modelId), def];
	persistProvider(pi, providerId, config, ({ signal }) =>
		fetchModelCatalogue(baseUrl, apiKeyRef, signal).then((rows) =>
			rows.map((m) => ({
				id: m.id,
				name: m.id,
				reasoning,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: m.contextWindow ?? contextWindow,
				maxTokens: m.maxTokens ?? maxTokens,
			})),
		),
	);
	const settings = readJson(settingsPath());
	const levels = (settings.modelThinkingLevels ?? {}) as Record<string, string>;
	levels[`${providerId}/${modelId}`] = level;
	settings.modelThinkingLevels = levels;
	writeJson(settingsPath(), settings);
	ctx.ui.notify(tr`已添加模型 ${modelId} 到 ${providerId}`, "info");
}

/**
 * Provider-level edit: Base URL / API key / API style / extra headers /
 * thinkingFormat. Unlike editModelInProvider (per-model metadata), this changes
 * the provider entry itself and re-registers it so all models move with it.
 * Each prompt is pre-filled with the current value; Enter keeps it.
 */
async function editProviderConfig(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	providerId: string,
	config: ProviderConfig,
): Promise<void> {
	const fields = await ctx.ui.select(tr("编辑服务商：选择字段"), [
		`${tr("Base URL")}：${config.baseUrl || tr("未设置")}`,
		`${tr("API key")}：${config.apiKey ? `***${config.apiKey.slice(-4)}` : tr("未设置")}`,
		`${tr("API 格式")}：${config.api || tr("未设置")}`,
		`${tr("额外请求头")}：${config.headers ? Object.keys(config.headers).length + tr(" 项") : tr("未设置")}`,
		`${tr("thinking 格式")}：${config.compat?.thinkingFormat ?? tr("自动检测")}`,
	]);
	if (!fields) return;

	let changed = false;
	if (fields.startsWith(tr("Base URL"))) {
		const raw = (await ctx.ui.input(tr("输入 Base URL (http/https)"), config.baseUrl ?? ""))?.trim();
		if (raw && URL_RE.test(raw) && raw !== config.baseUrl) {
			config.baseUrl = raw.replace(/\/+$/, "");
			changed = true;
		}
	} else if (fields.startsWith(tr("API key"))) {
		const raw = (await ctx.ui.input(tr("输入 API key"), config.apiKey ?? ""))?.trim();
		if (raw && raw !== config.apiKey) {
			config.apiKey = raw;
			changed = true;
		}
	} else if (fields.startsWith(tr("API 格式"))) {
		const styleChoice = await ctx.ui.select(
			tr("6/7 API 格式"),
			API_STYLES.map((s) => s.label),
		);
		if (styleChoice) {
			const style = API_STYLES.find((s) => s.label === styleChoice)?.id;
			if (style && style !== config.api) {
				config.api = style;
				// Per-model api follows the provider unless a model overrides it.
				for (const m of config.models ?? []) m.api = style;
				changed = true;
			}
		}
	} else if (fields.startsWith(tr("额外请求头"))) {
		const current = Object.entries(config.headers ?? {})
			.map(([k, v]) => `${k}:${v}`)
			.join(",");
		const raw = (await ctx.ui.input(tr("额外请求头（格式 K:V,K:V，回车清空）"), current))?.trim();
		const headers: Record<string, string> = {};
		for (const pair of raw?.split(",") ?? []) {
			const idx = pair.indexOf(":");
			if (idx > 0) headers[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
		}
		config.headers = Object.keys(headers).length > 0 ? headers : undefined;
		changed = true;
	} else if (fields.startsWith(tr("thinking 格式"))) {
		const formatChoice = await ctx.ui.select(tr("thinking 格式"), [
			tr("默认（Pi 按 URL 自动检测）"),
			"openai — reasoning_effort",
			"deepseek — thinking.type + reasoning_effort",
			"qwen — enable_thinking",
			"qwen-chat-template — chat_template_kwargs",
			"zai — thinking.type",
			"openrouter — reasoning.effort",
			"together — reasoning.enabled",
			"baseten — chat_template_args",
			"chat-template — chat_template_kwargs",
			tr("string-thinking — 顶层 thinking"),
		]);
		if (formatChoice) {
			const fmt = formatChoice.split(" — ")[0];
			const compat = { ...(config.compat ?? {}) };
			if (fmt === tr("默认（Pi 按 URL 自动检测）")) {
				delete compat.thinkingFormat;
				config.compat = Object.keys(compat).length > 0 ? compat : undefined;
			} else {
				compat.thinkingFormat = fmt as ThinkingFormat;
				config.compat = compat;
			}
			// Keep models in sync (Pi merges provider compat into each model).
			for (const m of config.models ?? []) {
				if (fmt === tr("默认（Pi 按 URL 自动检测）")) {
					m.compat = m.compat ? { ...m.compat } : undefined;
					delete m.compat?.thinkingFormat;
				} else {
					m.compat = { ...(m.compat ?? {}), thinkingFormat: fmt as ThinkingFormat };
				}
			}
			changed = true;
		}
	}

	if (!changed) {
		ctx.ui.notify(tr("没有变更"), "info");
		return;
	}
	persistProvider(pi, providerId, config);
	ctx.ui.notify(tr`已更新服务商 ${providerId} 的设置`, "info");
}

/**
 * Edit an existing model's display name / context window / max output tokens,
 * and supported thinking levels. Each numeric prompt is pre-filled with the
 * current value; Enter keeps it.
 */
async function editModelInProvider(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	providerId: string,
	config: ProviderConfig,
): Promise<void> {
	const defs = (config.models ?? []) as ModelDefinition[];
	const picked = await ctx.ui.select(
		tr("编辑：选择模型"),
		defs.map((m) => m.id),
	);
	if (!picked) return;
	const def = defs.find((m) => m.id === picked);
	if (!def) return;

	const name = (await ctx.ui.input(tr("5/7 显示名称 (可选，回车跳过)"), def.name))?.trim() || def.name;
	const contextRaw = await ctx.ui.input(tr("输入上下文窗口 tokens"), String(def.contextWindow));
	const contextWindow = Number.parseInt(contextRaw ?? "", 10) || def.contextWindow;
	const maxRaw = await ctx.ui.input(tr("输入最大输出 tokens"), String(def.maxTokens));
	const maxTokens = Number.parseInt(maxRaw ?? "", 10) || def.maxTokens;

	const currentLevels = THINKING_LEVELS.filter(
		(level) => def.thinkingLevelMap?.[level] !== null && def.thinkingLevelMap?.[level] !== undefined,
	);
	const supported = await selectSupportedThinkingLevels(ctx, tr("编辑：勾选支持的思考强度"), undefined, currentLevels);
	if (!supported) return;
	const levelMap = buildThinkingLevelMap(supported);
	const reasoning = hasReasoning(levelMap);

	const levelsChanged =
		supported.length !== currentLevels.length || supported.some((level) => !currentLevels.includes(level));
	if (name === def.name && contextWindow === def.contextWindow && maxTokens === def.maxTokens && !levelsChanged) {
		ctx.ui.notify(tr("没有变更"), "info");
		return;
	}
	def.name = name;
	def.contextWindow = contextWindow;
	def.maxTokens = maxTokens;
	def.reasoning = reasoning;
	def.thinkingLevelMap = levelMap;
	persistProvider(pi, providerId, config);
	const settings = readJson(settingsPath());
	const levels = (settings.modelThinkingLevels ?? {}) as Record<string, string>;
	levels[`${providerId}/${def.id}`] = defaultThinkingFrom(supported);
	settings.modelThinkingLevels = levels;
	writeJson(settingsPath(), settings);
	ctx.ui.notify(tr`已更新模型 ${def.id}`, "info");
}

// ---------------------------------------------------------------------------
// Loop guard
// ---------------------------------------------------------------------------

interface CallSignatureCount {
	/** Consecutive calls with the same (tool, args) signature. */
	count: number;
	/** Consecutive times this signature produced an identical result. */
	outcomeCount: number;
	lastResultHash: string | undefined;
	warned: boolean;
}

export function installLoopGuard(pi: ExtensionAPI): void {
	const WARN = 3; // warn on the 3rd identical call
	const BLOCK = 5; // block + terminate on the 5th
	const OUTCOME_WARN = 2;
	const OUTCOME_BLOCK = 3;
	const GLOBAL_BREAK = 30;
	const WINDOW = GLOBAL_BREAK;

	// One entry per tool call, in order. tool_result fills `resultHash` for the
	// last entry (the call it belongs to).
	const history: Array<{ sig: string; resultHash: string | undefined }> = [];
	const streaks = new Map<string, CallSignatureCount>();

	const hash = (value: unknown): string => JSON.stringify(value);

	function signature(toolName: string, input: unknown): string {
		return `${toolName}:${hash(input)}`;
	}

	pi.on("tool_result", async (event) => {
		const last = history[history.length - 1];
		if (!last) return;
		last.resultHash = hash({
			isError: event.isError,
			content: event.content,
		});
	});

	pi.on("tool_call", async (event, ctx) => {
		const sig = signature(event.toolName, event.input);
		const streak: CallSignatureCount = {
			...(streaks.get(sig) ?? {
				count: 0,
				outcomeCount: 0,
				lastResultHash: undefined,
				warned: false,
			}),
		};

		// Result of the most recent previous call with this same signature.
		let previousResult: string | undefined;
		for (let i = history.length - 1; i >= 0; i--) {
			if (history[i].sig === sig) {
				previousResult = history[i].resultHash;
				break;
			}
		}
		const sameOutcome =
			previousResult !== undefined &&
			streak.lastResultHash !== undefined &&
			previousResult === streak.lastResultHash;

		streak.count += 1;
		streak.outcomeCount = sameOutcome ? streak.outcomeCount + 1 : 0;
		streak.lastResultHash = previousResult;
		streaks.set(sig, streak);

		history.push({ sig, resultHash: undefined });
		while (history.length > WINDOW) history.shift();

		// Global runaway protection: 30 tool calls with no new signature variety.
		const distinct = new Set(history.map((h) => h.sig)).size;
		if (history.length >= GLOBAL_BREAK && distinct <= 2) {
			return {
				block: true,
				reason: tr`[loop-guard] 全局熔断：最近 ${GLOBAL_BREAK} 次调用始终在 ${distinct} 种动作间打转，已停止。`,
				terminate: true,
			};
		}

		// Same call + same result N times is the strongest loop signal.
		if (streak.outcomeCount >= OUTCOME_BLOCK || streak.count >= BLOCK) {
			return {
				block: true,
				reason: tr`[loop-guard] ${event.toolName} 相同调用已重复 ${streak.count} 次（相同结果 ${streak.outcomeCount} 次），已阻止。请换一种做法。`,
				terminate: true,
			};
		}

		if (!streak.warned && (streak.count === WARN || streak.outcomeCount === OUTCOME_WARN)) {
			streak.warned = true;
			ctx.ui.notify(
				tr`[loop-guard] ${event.toolName} 连续 ${streak.count} 次相同调用（相同结果 ${streak.outcomeCount} 次），注意避免无意义循环`,
				"warning",
			);
		}
		return undefined;
	});
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI): void {
	pi.registerCommand("setup-provider", {
		description: tr("Qoder-style BYOK provider wizard (with model discovery + loop guard)"),
		handler: async (args, ctx) => {
			void args;
			await runWizard(pi, ctx);
		},
	});

	pi.registerCommand("manage-models", {
		description: tr("Wizard-based model manager (add / batch add / delete / batch thinking levels)"),
		handler: async (args, ctx) => {
			void args;
			await runModelManager(pi, ctx);
		},
	});

	installLoopGuard(pi);

	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.setStatus(
			"qoder-wizard",
			tr("qoder-wizard: /setup-provider 配置 · /manage-models 管理模型 · loop-guard 已启用"),
		);
	});
}
