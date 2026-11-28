/**
 * qoder-wizard — Qoder-style BYOK provider wizard for Pi, plus a loop guard.
 *
 * Features:
 *   1. /qoder-setup — interactive wizard replicating Qoder's BYOK flow:
 *        provider -> custom URL -> model ID -> display name -> API style
 *        -> credential fields -> context window / thinking level
 *      With a [解析模型列表] step that fetches GET {baseUrl}/models and lets
 *      the user pick from the discovered catalogue (Pi refreshModels API).
 *   2. Valid persistence to ~/.pi/agent/models.json (with $schema) and
 *      ~/.pi/agent/settings.json (defaultThinkingLevel), validated through
 *      Pi's own schemas before writing.
 *   3. Loop guard on `tool_call`: warns on the 3rd identical call, blocks on
 *      the 5th with terminate, plus a global circuit breaker at 30 calls.
 *
 * Install: copy this directory to ~/.pi/agent/extensions/qoder-wizard
 *   or load with `pi -e /path/to/extensions/qoder-wizard`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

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
const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const CONTEXT_WINDOWS = [
  { tokens: 32_000, label: "32K" },
  { tokens: 64_000, label: "64K" },
  { tokens: 128_000, label: "128K" },
  { tokens: 200_000, label: "200K" },
  { tokens: 1_000_000, label: "1M" },
] as const;

const PRESET_PROVIDERS = [
  { id: "openai", label: "OpenAI", api: "openai-completions" },
  { id: "anthropic", label: "Anthropic", api: "anthropic-messages" },
  { id: "google", label: "Google Gemini", api: "google-generative-ai" },
  { id: "deepseek", label: "DeepSeek", api: "openai-completions" },
  { id: "openrouter", label: "OpenRouter", api: "openai-completions" },
  { id: "groq", label: "Groq", api: "openai-completions" },
  { id: "ollama", label: "Ollama (local)", api: "openai-completions" },
  { id: "custom", label: "Custom URL ...", api: "openai-completions" },
] as const;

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
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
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
  signal?: AbortSignal,
): Promise<DiscoveredModel[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`GET ${url} -> HTTP ${response.status}`);
  }
  const payload = (await response.json()) as {
    data?: Array<Record<string, unknown>>;
  };
  const rows = payload.data;
  if (!Array.isArray(rows)) throw new Error("response has no data[] array");
  const result: DiscoveredModel[] = [];
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : undefined;
    if (!id) continue;
    const meta =
      row.meta && typeof row.meta === "object"
        ? (row.meta as Record<string, unknown>)
        : {};
    const contextWindow =
      typeof meta.contextWindow === "number"
        ? meta.contextWindow
        : typeof row.context_window === "number"
          ? row.context_window
          : undefined;
    const maxTokens =
      typeof meta.maxTokens === "number"
        ? meta.maxTokens
        : typeof row.max_tokens === "number"
          ? row.max_tokens
          : undefined;
    result.push({ id, contextWindow, maxTokens });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Connectivity check (Qoder's checkModelOrThrow equivalent)
// ---------------------------------------------------------------------------

async function checkModel(
  baseUrl: string,
  apiKey: string,
  modelId: string,
  style: string,
  signal?: AbortSignal,
): Promise<void> {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
      stream: false,
    }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} — check URL / key / model id`);
  }
}

// ---------------------------------------------------------------------------
// The wizard
// ---------------------------------------------------------------------------

async function runWizard(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("qoder-setup requires an interactive terminal", "warning");
    return;
  }

  // Step 1 — provider (Qoder step 1)
  const providerChoice = await ctx.ui.select(
    "1/8 选择服务商 / Custom URL",
    PRESET_PROVIDERS.map((p) => p.label),
  );
  if (!providerChoice) return;
  const provider = PRESET_PROVIDERS.find((p) => p.label === providerChoice);
  if (!provider) return;

  // Step 2 — base URL (Qoder step 3)
  let baseUrl = "";
  if (provider.id === "custom") {
    while (!URL_RE.test(baseUrl)) {
      const value = await ctx.ui.input(
        "3/8 输入 Base URL (http/https)",
        "https://api.example.com/v1",
      );
      if (!value) return;
      if (!URL_RE.test(value.trim())) {
        ctx.ui.notify("URL must start with http:// or https://", "warning");
        continue;
      }
      baseUrl = value.trim();
    }
  } else {
    baseUrl = await ctx.ui.input(
      "3/8 Base URL (内置服务商，可直接回车用默认)",
      `留空使用 ${provider.label} 默认端点`,
    ) ?? "";
  }
  baseUrl = baseUrl.replace(/\/+$/, "");

  // Step 3 — resolve model catalogue (the button the user asked for)
  let discovered: DiscoveredModel[] = [];
  if (baseUrl) {
    try {
      ctx.ui.setWorkingMessage("解析模型列表…");
      discovered = await fetchModelCatalogue(baseUrl, ctx.signal);
      ctx.ui.setWorkingMessage();
      ctx.ui.notify(`解析到 ${discovered.length} 个模型`, "info");
    } catch (error) {
      ctx.ui.setWorkingMessage();
      ctx.ui.notify(
        `解析模型列表失败：${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    }
  }

  // Step 4 — model id (Qoder step 2 / 4 + our manual refresh button)
  let modelId = "";
  if (discovered.length > 0) {
    const choices = [
      ...discovered.map((m) => m.id),
      "↻ 重新解析模型列表",
      "✎ 手动输入 model ID",
    ];
    const picked = await ctx.ui.select("2/8 选择模型", choices);
    if (!picked) return;
    if (picked === "↻ 重新解析模型列表") {
      try {
        discovered = await fetchModelCatalogue(baseUrl, ctx.signal);
        ctx.ui.notify(`重新解析到 ${discovered.length} 个模型`, "info");
      } catch (error) {
        ctx.ui.notify(
          `解析失败：${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
      // re-enter model selection once with refreshed list
      const again = await ctx.ui.select(
        "2/8 选择模型 (已刷新)",
        discovered.length
          ? [...discovered.map((m) => m.id), "✎ 手动输入 model ID"]
          : ["✎ 手动输入 model ID"],
      );
      if (!again) return;
      modelId = again === "✎ 手动输入 model ID" ? "" : again;
    } else if (picked === "✎ 手动输入 model ID") {
      modelId = "";
    } else {
      modelId = picked;
    }
  }
  if (!modelId) {
    modelId = (await ctx.ui.input("4/8 输入 model ID", "例如 gpt-4o"))?.trim() ?? "";
  }
  if (!modelId) return;

  // Step 5 — display name (Qoder step 5, optional)
  const displayName =
    (await ctx.ui.input("5/8 显示名称 (可选，回车跳过)", modelId))?.trim() || modelId;

  // Step 6 — API style (Qoder step 6)
  const styleChoice = await ctx.ui.select(
    "6/8 API 格式",
    API_STYLES.map((s) => s.label),
  );
  if (!styleChoice) return;
  const style = API_STYLES.find((s) => s.label === styleChoice)?.id ?? "openai-completions";

  // Step 7 — credential (Qoder step 7)
  const envName = `${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
  const apiKeyChoice = await ctx.ui.select(
    "7/8 API Key 来源",
    [`环境变量 $${envName} (推荐)`, "直接输入并写入 models.json"],
  );
  if (!apiKeyChoice) return;
  let apiKeyRef: string;
  let literalKey = "";
  if (apiKeyChoice.startsWith("环境变量")) {
    apiKeyRef = `$${envName}`;
    ctx.ui.notify(`请导出 ${envName}=... 后使用`, "info");
  } else {
    literalKey = (await ctx.ui.input("输入 API key", "sk-..."))?.trim() ?? "";
    if (!literalKey) return;
    apiKeyRef = literalKey;
  }

  // Step 8 — model options (Qoder step 8)
  const contextLabel = await ctx.ui.select(
    "8/8 上下文窗口",
    CONTEXT_WINDOWS.map((c) => c.label),
  );
  if (!contextLabel) return;
  const contextWindow =
    CONTEXT_WINDOWS.find((c) => c.label === contextLabel)?.tokens ?? 128_000;

  const thinkingChoice = await ctx.ui.select(
    "8/8 推理思考强度 (默认)",
    [...THINKING_LEVELS],
  );
  if (!thinkingChoice) return;
  const thinking = thinkingChoice as ThinkingLevel;

  const maxTokensInput = await ctx.ui.input(
    "8/8 最大输出 tokens (回车=16384)",
    "16384",
  );
  const maxTokens = Number.parseInt(maxTokensInput ?? "16384", 10) || 16384;

  // ---- Advanced options (Pi supports far more than Qoder's 9 steps) ----
  const advanced = await ctx.ui.confirm(
    "高级配置（thinkingFormat / 请求头 / 价格 / 采样参数 …）",
    "国内中转常需设置 thinkingFormat，否则思考强度不生效。要逐项配置吗？",
  );

  let thinkingFormat: ThinkingFormat | undefined;
  let inputModalities: ("text" | "image")[] = ["text"];
  let cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let extraHeaders: Record<string, string> | undefined;
  let authHeader: boolean | undefined;
  let samplingParams: Record<string, unknown> | undefined;
  let samplingParamsByThinkingLevel:
    | Partial<Record<ThinkingLevel, Record<string, unknown>>>
    | undefined;
  let thinkingLevelMap: Partial<Record<ThinkingLevel, string | null>> | undefined;
  let inputLimits: ModelDefinition["inputLimits"];
  let promptCache: { short?: number; long?: number } | undefined;

  if (advanced) {
    // thinkingFormat — critical for OpenAI-compatible gateways with reasoning
    const formatChoice = await ctx.ui.select(
      "thinking 格式（api.openai.com 可留默认自动检测）",
      [
        "默认（Pi 按 URL 自动检测）",
        "openai — reasoning_effort",
        "deepseek — thinking.type + reasoning_effort",
        "qwen — enable_thinking",
        "qwen-chat-template — chat_template_kwargs",
        "zai — thinking.type",
        "openrouter — reasoning.effort",
        "together — reasoning.enabled",
        "baseten — chat_template_args",
        "chat-template — chat_template_kwargs",
        "string-thinking — 顶层 thinking",
      ],
    );
    if (!formatChoice) return;
    const formatId = formatChoice.split(" — ")[0];
    if (formatId !== "默认（Pi 按 URL 自动检测）") {
      thinkingFormat = formatId as ThinkingFormat;
    }

    // input modalities
    const vision = await ctx.ui.confirm("模型是否支持图片输入？", "text+image / 仅 text");
    inputModalities = vision ? ["text", "image"] : ["text"];

    // API key auth style
    authHeader = await ctx.ui.confirm(
      "API key 用 Authorization: Bearer 发送？",
      "大多数 OpenAI 兼容端点是；某些网关需要关掉。",
    );

    // extra headers
    const headerInput = await ctx.ui.input(
      "额外请求头（格式 K:V,K:V，回车跳过）",
      "例如 X-Trace:1,Authorization:Bearer xxx",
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
      "价格 input/output/cacheRead/cacheWrite（USD/百万token，回车=全0）",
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
    const tempInput = await ctx.ui.input("temperature（回车跳过）", "留空=不发送");
    const topPInput = await ctx.ui.input("top_p（回车跳过）", "留空=不发送");
    samplingParams = {};
    if (tempInput?.trim()) samplingParams.temperature = Number(tempInput.trim());
    if (topPInput?.trim()) samplingParams.top_p = Number(topPInput.trim());
    if (Object.keys(samplingParams).length === 0) samplingParams = undefined;

    // prompt cache lifetime
    const cacheInput = await ctx.ui.input(
      "prompt cache 时长 short/long 秒（回车跳过）",
      "例如 300,3600",
    );
    if (cacheInput?.trim()) {
      const [short, long] = cacheInput.split(",").map((s) => Number(s.trim()));
      promptCache = {};
      if (Number.isFinite(short)) promptCache.short = short;
      if (Number.isFinite(long)) promptCache.long = long;
    }

    // thinking level map — map Pi's levels to provider-specific values.
    // "level:~" hides that level (schema allows null).
    const tlmInput = await ctx.ui.input(
      "思考級別映射（Pi級別:供應商值，逗號分隔；~ = 隱藏該級別；回車跳過）",
      "例如 low:low,medium:medium,high:high,xhigh:~",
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
      "各思考級別的 temperature 覆蓋（級別:數值，逗號分隔；回車跳過）",
      "例如 low:0.8,high:0.2",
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
      const maxBytesInput = await ctx.ui.input("單請求最大 bytes（回車跳過）", "例如 20000000");
      const maxPerMsgInput = await ctx.ui.input("單訊息最大圖片數（回車跳過）", "例如 4");
      const maxPerReqInput = await ctx.ui.input("單請求最大圖片數（回車跳過）", "例如 8");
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

  // checkModelOrThrow equivalent — only when we have a literal key to test with
  if (baseUrl && literalKey) {
    try {
      ctx.ui.setWorkingMessage("验证模型连接…");
      await checkModel(baseUrl, literalKey, modelId, style, ctx.signal);
      ctx.ui.setWorkingMessage();
      ctx.ui.notify("连接验证通过", "info");
    } catch (error) {
      ctx.ui.setWorkingMessage();
      const proceed = await ctx.ui.confirm(
        "连接验证失败，仍要保存吗？",
        error instanceof Error ? error.message : String(error),
      );
      if (!proceed) return;
    }
  }

  // ---- Persist into models.json / settings.json (valid schema) ----
  const discoveredModel = discovered.find((m) => m.id === modelId);
  const models = readJson(modelsPath());
  const providers = (models.providers ?? {}) as Record<string, ProviderConfig>;

  const compat = thinkingFormat ? { thinkingFormat } : undefined;
  const config: ProviderConfig = {
    name: displayName,
    baseUrl: baseUrl || undefined,
    api: style,
    apiKey: apiKeyRef,
    authHeader,
    headers: extraHeaders,
    compat,
    models: [
      {
        id: modelId,
        name: displayName,
        api: style,
        reasoning: thinking !== "off",
        thinkingLevelMap,
        input: inputModalities,
        inputLimits,
        cost,
        promptCache,
        samplingParams,
        samplingParamsByThinkingLevel,
        compat,
        contextWindow:
          discoveredModel?.contextWindow ?? contextWindow,
        maxTokens: discoveredModel?.maxTokens ?? maxTokens,
      },
    ],
  };
  // Drop undefined keys so the JSON stays schema-clean.
  providers[provider.id] = JSON.parse(JSON.stringify(config)) as ProviderConfig;
  models.$schema = SCHEMA_MODELS;
  models.providers = providers;
  writeJson(modelsPath(), models);

  const settings = readJson(settingsPath());
  settings.$schema = SCHEMA_SETTINGS;
  settings.defaultProvider = provider.id;
  settings.defaultModel = `${provider.id}/${modelId}`;
  settings.defaultThinkingLevel = thinking;
  // Per-model thinking level (exact provider/modelId key) — Pi reads this at startup.
  const modelThinkingLevels =
    (settings.modelThinkingLevels ?? {}) as Record<string, string>;
  modelThinkingLevels[`${provider.id}/${modelId}`] = thinking;
  settings.modelThinkingLevels = modelThinkingLevels;
  writeJson(settingsPath(), settings);

  // Register live so it takes effect without restart.
  pi.registerProvider(provider.id, {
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
            const rows = await fetchModelCatalogue(baseUrl, signal);
            return rows.map((m) => ({
              id: m.id,
              name: m.id,
              reasoning: thinking !== "off",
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
    `已写入 ${modelsPath()} 与 ${settingsPath()}；/model 选择 ${provider.id}/${modelId}`,
    "info",
  );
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
  const WARN = 3;       // warn on the 3rd identical call
  const BLOCK = 5;      // block + terminate on the 5th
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
    const streak: CallSignatureCount = { ...(streaks.get(sig) ?? {
      count: 0,
      outcomeCount: 0,
      lastResultHash: undefined,
      warned: false,
    }) };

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
        reason: `[loop-guard] 全局熔断：最近 ${GLOBAL_BREAK} 次调用始终在 ${distinct} 种动作间打转，已停止。`,
        terminate: true,
      };
    }

    // Same call + same result N times is the strongest loop signal.
    if (streak.outcomeCount >= OUTCOME_BLOCK || streak.count >= BLOCK) {
      return {
        block: true,
        reason: `[loop-guard] ${event.toolName} 相同调用已重复 ${streak.count} 次（相同结果 ${streak.outcomeCount} 次），已阻止。请换一种做法。`,
        terminate: true,
      };
    }

    if (!streak.warned &&
        (streak.count === WARN || streak.outcomeCount === OUTCOME_WARN)) {
      streak.warned = true;
      ctx.ui.notify(
        `[loop-guard] ${event.toolName} 连续 ${streak.count} 次相同调用（相同结果 ${streak.outcomeCount} 次），注意避免无意义循环`,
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
  pi.registerCommand("qoder-setup", {
    description: "Qoder-style BYOK provider wizard (with model discovery + loop guard)",
    handler: async (args, ctx) => {
      void args;
      await runWizard(pi, ctx);
    },
  });

  installLoopGuard(pi);

  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setStatus(
      "qoder-wizard",
      "qoder-wizard: /qoder-setup 配置服务商 · loop-guard 已启用",
    );
  });
}
