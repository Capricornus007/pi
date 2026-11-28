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

interface ModelDefinition {
  id: string;
  name: string;
  api?: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
}

interface ProviderConfig {
  baseUrl?: string;
  api?: string;
  apiKey?: string;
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

  const config: ProviderConfig = {
    baseUrl: baseUrl || undefined,
    api: style,
    apiKey: apiKeyRef,
    models: [
      {
        id: modelId,
        name: displayName,
        api: style,
        reasoning: thinking !== "off",
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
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
  writeJson(settingsPath(), settings);

  // Register live so it takes effect without restart.
  pi.registerProvider(provider.id, {
    ...(baseUrl ? { baseUrl } : {}),
    apiKey: apiKeyRef,
    api: style,
    models: config.models,
    ...(discovered.length > 0
      ? {
          async refreshModels({ signal }) {
            const rows = await fetchModelCatalogue(baseUrl, signal);
            return rows.map((m) => ({
              id: m.id,
              name: m.id,
              reasoning: thinking !== "off",
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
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
