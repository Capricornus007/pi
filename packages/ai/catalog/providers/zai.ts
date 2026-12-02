import type { Model } from "../../src/types.ts";
import { defineProvider, modelsDevModels, type ProviderContext } from "../define.ts";
import { getEffortThinkingLevelMap } from "../reasoning.ts";
import { modelsDevChatModels, modelsDevCost } from "../sources/models-dev.ts";

// Tool-call streaming (`tool_stream`) is rejected by the GLM-4.5 generation.
const TOOL_STREAM_UNSUPPORTED_MODEL_IDS = new Set(["glm-4.5", "glm-4.5-air", "glm-4.5-flash", "glm-4.5v"]);

/** Coding Plan-only models with no pay-as-you-go API price; always report zero cost. */
const ZERO_COST_CODING_PLAN_IDS = new Set(["glm-5.2-highspeed", "glm-5.4"]);

/** The Z.AI coding plans. The international and China plans list the same models. */
export function zaiCodingPlanModels(ctx: ProviderContext, source: string, baseUrl: string) {
	// Coding-plan entries carry plan prices; show the pay-as-you-go API rates.
	const apiModels = new Map(modelsDevChatModels(ctx.sources.modelsDev, "zai").map((model) => [model.id, model]));
	return modelsDevModels(ctx, source, {
		api: "openai-completions",
		baseUrl,
		map: (model, source): Model<"openai-completions"> => {
			const thinkingLevelMap = getEffortThinkingLevelMap(source.reasoningOptions ?? []);
			if (thinkingLevelMap && (model.id === "glm-5.2" || model.id === "glm-5.2-highspeed")) {
				thinkingLevelMap.off = "none";
			}
			const apiModel = apiModels.get(model.id);
			return {
				...model,
				...(thinkingLevelMap ? { thinkingLevelMap } : {}),
				// Coding Plan 型號大多借用同 id 的 API 價格（方案本身沒定價）。
				// 但這兩個是方案專屬／無對應 API 計價，上游 models.dev 後來誤把
				// glm-5.2 的價格掛到它們身上，仍須強制為 0。
				cost: modelsDevCost(
					ZERO_COST_CODING_PLAN_IDS.has(model.id)
						? { input: 0, output: 0 }
						: apiModel?.source.cost
							? apiModel.cost
							: source.cost,
				),
				compat: {
					thinkingFormat: "zai",
					...(thinkingLevelMap ? { supportsReasoningEffort: true } : {}),
					...(!TOOL_STREAM_UNSUPPORTED_MODEL_IDS.has(model.id) ? { zaiToolStream: true } : {}),
				},
			};
		},
	});
}

export const ZAI_COMPLETIONS_COMPAT = {
	supportsStore: false,
	supportsReasoningEffort: false,
	maxTokensField: "max_tokens",
	thinkingFormat: "zai",
	supportsStrictMode: true,
} as const;

export default defineProvider({
	id: "zai",
	models: (ctx) => zaiCodingPlanModels(ctx, "zai-coding-plan", "https://api.z.ai/api/coding/paas/v4"),
	compat: { "openai-completions": ZAI_COMPLETIONS_COMPAT },
});
