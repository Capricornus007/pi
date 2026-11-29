// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Catalog keys and values intentionally contain ${} interpolation markers.
/**
 * Self-contained i18n for the setup-provider wizard extension.
 *
 * The wizard's original strings are Simplified Chinese (they were authored in
 * Chinese). English is provided as a full translation and Traditional Chinese
 * (Taiwan) as well. Locale is resolved from PI_LANG / LANG / LC_ALL, matching
 * the core CLI. No external translation API is used.
 */
type Locale = "en" | "zh-Hant-TW" | "zh-CN";

type Dict = Record<string, string>;

function normalize(input: string | undefined): Locale {
	if (!input) return "en";
	const tag = input.trim().replace(/_/g, "-").replace(/\..*$/, "").toLowerCase();
	if (tag.startsWith("en")) return "en";
	if (tag.startsWith("zh")) {
		if (tag.includes("hant") || tag.includes("-tw") || tag.includes("-hk") || tag.includes("-mo")) {
			return "zh-Hant-TW";
		}
		return "zh-CN";
	}
	return "en";
}

// English is the base locale; PI_LANG (or the system locale) opts into a catalog.
let locale: Locale = normalize(process.env.PI_LANG || process.env.LC_ALL || process.env.LANG);

export function setWizardLocale(value: string): void {
	locale = normalize(value);
}

const dict: Record<Locale, Dict> = {
	"zh-CN": {}, // identity: source strings are already Simplified Chinese
	"zh-Hant-TW": {
		"1/7 选择服务商 / Custom URL": "1/7 選擇服務提供者 / 自訂 URL",
		"2/7 输入 Base URL (http/https)": "2/7 輸入 Base URL (http/https)",
		"https://api.example.com/v1": "https://api.example.com/v1",
		"2/7 Base URL (内置服务商，可直接回车用默认)": "2/7 Base URL (內建服務提供者，可直接按 Enter 用預設)",
		"留空使用 ${} 默认端点": "留空使用 ${} 預設端點",
		"解析模型列表…": "解析模型清單…",
		"解析到 ${} 个模型": "解析到 ${} 個模型",
		"解析模型列表失败：${}": "解析模型清單失敗：${}",
		"↻ 重新解析模型列表": "↻ 重新解析模型清單",
		"✎ 手动输入 model ID": "✎ 手動輸入 model ID",
		"4/7 选择模型": "4/7 選擇模型",
		"重新解析到 ${} 个模型": "重新解析到 ${} 個模型",
		"解析失败：${}": "解析失敗：${}",
		"4/7 选择模型 (已刷新)": "4/7 選擇模型 (已重新整理)",
		"4/7 输入 model ID": "4/7 輸入 model ID",
		"例如 gpt-4o": "例如 gpt-4o",
		"5/7 显示名称 (可选，回车跳过)": "5/7 顯示名稱 (選填，按 Enter 跳過)",
		"6/7 API 格式": "6/7 API 格式",
		"3/7 API Key 来源": "3/7 API Key 來源",
		"环境变量 $${} (推荐)": "環境變數 ${} (建議)",
		"直接输入并写入 models.json": "直接輸入並寫入 models.json",
		环境变量: "環境變數",
		"请导出 ${}=... 后使用": "請先匯出 ${}=... 再使用",
		"输入 API key": "輸入 API key",
		"sk-...": "sk-...",
		"7/7 上下文窗口": "7/7 上下文視窗",
		"✓ 自动检测 ${} tokens": "✓ 自動檢測 ${} tokens",
		"✎ 手动输入": "✎ 手動輸入",
		"输入上下文窗口 tokens": "輸入上下文視窗 tokens",
		"例如 128000": "例如 128000",
		"✓ 自动推断 ${}": "✓ 自動推斷 ${}",
		"7/7 推理思考强度 (默认)": "7/7 推理思考強度 (預設)",
		"7/7 最大输出 tokens (回车=16384)": "7/7 最大輸出 tokens (Enter=16384)",
		"7/7 最大输出 tokens (检测值 ${}，回车采用)": "7/7 最大輸出 tokens (檢測值 ${}，Enter 採用)",
		"16384": "16384",
		"高级配置（thinkingFormat / 请求头 / 价格 / 采样参数 …）":
			"進階設定 (thinkingFormat / 請求標頭 / 價格 / 取樣參數 …)",
		"国内中转常需设置 thinkingFormat，否则思考强度不生效。要逐项配置吗？":
			"國內中轉常需設定 thinkingFormat，否則思考強度不會生效。要逐項設定嗎？",
		"thinking 格式（api.openai.com 可留默认自动检测）": "thinking 格式 (api.openai.com 可保留預設自動偵測)",
		"默认（Pi 按 URL 自动检测）": "預設 (Pi 依 URL 自動偵測)",
		"string-thinking — 顶层 thinking": "string-thinking — 頂層 thinking",
		"模型是否支持图片输入？": "模型是否支援圖片輸入？",
		"text+image / 仅 text": "text+image / 僅 text",
		"API key 用 Authorization: Bearer 发送？": "API key 用 Authorization: Bearer 傳送？",
		"大多数 OpenAI 兼容端点是；某些网关需要关掉。": "大多數 OpenAI 相容端點是；某些閘道需要關閉。",
		"额外请求头（格式 K:V,K:V，回车跳过）": "額外請求標頭 (格式 K:V,K:V，Enter 跳過)",
		"例如 X-Trace:1,Authorization:Bearer xxx": "例如 X-Trace:1,Authorization:Bearer xxx",
		"价格 input/output/cacheRead/cacheWrite（USD/百万token，回车=全0）":
			"價格 input/output/cacheRead/cacheWrite (USD/百萬 token，Enter=全 0)",
		"temperature（回车跳过）": "temperature (Enter 跳過)",
		"留空=不发送": "留空=不傳送",
		"top_p（回车跳过）": "top_p (Enter 跳過)",
		"prompt cache 时长 short/long 秒（回车跳过）": "prompt cache 時長 short/long 秒 (Enter 跳過)",
		"例如 300,3600": "例如 300,3600",
		"思考級別映射（Pi級別:供應商值，逗號分隔；~ = 隱藏該級別；回車跳過）":
			"思考級別對應 (Pi 級別:供應商值，逗號分隔；~ = 隱藏該級別；Enter 跳過)",
		"例如 low:low,medium:medium,high:high,xhigh:~": "例如 low:low,medium:medium,high:high,xhigh:~",
		"各思考級別的 temperature 覆蓋（級別:數值，逗號分隔；回車跳過）":
			"各思考級別的 temperature 覆蓋 (級別:數值，逗號分隔；Enter 跳過)",
		"例如 low:0.8,high:0.2": "例如 low:0.8,high:0.2",
		"單請求最大 bytes（回車跳過）": "單請求最大 bytes (Enter 跳過)",
		"例如 20000000": "例如 20000000",
		"單訊息最大圖片數（回車跳過）": "單訊息最大圖片數 (Enter 跳過)",
		"例如 4": "例如 4",
		"單請求最大圖片數（回車跳過）": "單請求最大圖片數 (Enter 跳過)",
		"例如 8": "例如 8",
		"验证模型连接…": "驗證模型連線…",
		连接验证通过: "連線驗證通過",
		"连接验证失败，仍要保存吗？": "連線驗證失敗，仍要儲存嗎？",
		"已写入 ${} 与 ${}；/model 选择 ${}/${}": "已寫入 ${} 與 ${}；/model 選擇 ${}/${}",
		配置服务商: "設定服務提供者",
		"loop-guard 已启用": "loop-guard 已啟用",
		"qoder-wizard: /setup-provider 配置服务商 · loop-guard 已启用":
			"qoder-wizard: /setup-provider 設定服務提供者 · loop-guard 已啟用",
		"Qoder-style BYOK provider wizard (with model discovery + loop guard)":
			"Qoder 風格自備金鑰服務提供者精靈（含模型清單解析 + 迴圈守衛）",
		"[loop-guard] 全局熔断：最近 ${} 次调用始终在 ${} 种动作间打转，已停止。":
			"[loop-guard] 全域熔斷：最近 ${} 次呼叫始終在 ${} 種動作間打轉，已停止。",
		"[loop-guard] ${} 相同调用已重复 ${} 次（相同结果 ${} 次），已阻止。请换一种做法。":
			"[loop-guard] ${} 相同呼叫已重複 ${} 次 (相同結果 ${} 次)，已阻止。請換一種做法。",
		"[loop-guard] ${} 连续 ${} 次相同调用（相同结果 ${} 次），注意避免无意义循环":
			"[loop-guard] ${} 連續 ${} 次相同呼叫 (相同結果 ${} 次)，注意避免無意義迴圈",
		需要交互式终端: "setup-provider 需要互動式終端機",
		"URL 必须以 http:// 或 https:// 开头": "URL 必須以 http:// 或 https:// 開頭",
		"自定义 URL ...": "自訂 URL ...",
		"Ollama（本机）": "Ollama (本機)",
		"☑": "☑",
		"☐": "☐",
		"批量添加：选择模型": "批次新增：選擇模型",
		"批量：上下文窗口": "批次：上下文視窗",
		"批量：最大输出 tokens (回车=16384)": "批次：最大輸出 tokens (Enter=16384)",
		"批量：最大输出 tokens (检测值 ${}，回车采用)": "批次：最大輸出 tokens (檢測值 ${}，Enter 採用)",
		"批量：选择支持的思考强度": "批次：選擇支援的思考強度",
		"尚无服务商，请先用 /setup-provider 添加": "尚無服務提供者，請先用 /setup-provider 新增",
		"管理模型：选择服务商": "管理模型：選擇服務提供者",
		查看模型列表: "檢視模型清單",
		"添加模型（向导）": "新增模型 (精靈)",
		批量添加模型: "批次新增模型",
		"删除模型（可多选）": "刪除模型 (可複選)",
		批量设置思考强度: "批次設定思考強度",
		返回: "返回",
		该服务商还没有模型: "該服務提供者還沒有模型",
		"模型列表（只读）": "模型清單 (唯讀)",
		"该服务商没有 Base URL，无法解析模型列表": "該服務提供者沒有 Base URL，無法解析模型清單",
		"删除：选择模型": "刪除：選擇模型",
		确认删除: "確認刪除",
		"批量思考强度：选择模型": "批次思考強度：選擇模型",
		设置这些模型支持的思考强度: "設定這些模型支援的思考強度",
		选择模型: "選擇模型",
		"Wizard-based model manager (add / batch add / delete / batch thinking levels)":
			"精靈式模型管理 (新增 / 批次新增 / 刪除 / 批次設定思考強度)",
		"qoder-wizard: /setup-provider 配置 · /manage-models 管理模型 · loop-guard 已启用":
			"qoder-wizard: /setup-provider 設定 · /manage-models 管理模型 · loop-guard 已啟用",
		"已批量添加 ${} 个模型到 ${}": "已批次新增 ${} 個模型到 ${}",
		"服务商 ${} 已不存在": "服務提供者 ${} 已不存在",
		"管理模型：${}（${} 个）": "管理模型：${} (${} 個)",
		"将删除 ${} 个模型（不会删除服务商本身），确定吗？": "將刪除 ${} 個模型 (不會刪除服務提供者本身)，確定嗎？",
		"已删除 ${} 个模型": "已刪除 ${} 個模型",
		"已将 ${} 个模型的思考强度设为 ${}": "已將 ${} 個模型的思考強度設為 ${}",
		"已添加模型 ${} 到 ${}": "已新增模型 ${} 到 ${}",
		"7/7 支持的思考强度（可多选）": "7/7 支援的思考強度 (可多選)",
		"批量设置：勾选支持的思考强度（可多选）": "批次設定：勾選支援的思考強度 (可多選)",
		重命名服务商: "重新命名服務提供者 ID",
		"新的服务商 ID（英文/数字/底线/连字号）": "新的服務提供者 ID (英文/數字/底線/連字號)",
		"服务商 ID 只能用英文、数字、底线与连字号": "服務提供者 ID 只能用英文、數字、底線與連字號",
		"已将服务商 ${} 重命名为 ${}，模型引用与预设已同步；请用 /model 确认新 id":
			"已將服務提供者 ${} 重新命名為 ${}，模型引用與預設已同步；請用 /model 確認新 ID",
		"服务商 ${} 已存在": "服務提供者 ${} 已存在",
		"☑ 批量勾选模型（空格多选）": "☑ 批次勾選模型 (空格多選)",
		"4/7 批量勾选模型（可多选）": "4/7 批次勾選模型 (可多選)",
		"已写入 ${} 个模型到 ${}；/model 选择 ${}/${}": "已寫入 ${} 個模型到 ${}；/model 選擇 ${}/${}",
		"1/7 服务商 ID（英文/数字/底线/连字号）": "1/7 服務提供者 ID (英文/數字/底線/連字號)",
		"服务商 ${} 已存在，请换一个 ID": "服務提供者 ${} 已存在，請換一個 ID",
		"✓ 自动检测（服务商未提供，用 128K）": "✓ 自動檢測 (服務提供者未提供，用 128K)",
		"✓ 自动检测（服务商未提供，用 16384）": "✓ 自動檢測 (服務提供者未提供，用 16384)",
		"7/7 最大输出 tokens": "7/7 最大輸出 tokens",
		"输入最大输出 tokens": "輸入最大輸出 tokens",
		"例如 16384": "例如 16384",
		"批量：最大输出 tokens": "批次：最大輸出 tokens",
		编辑模型: "編輯模型",
		"编辑：选择模型": "編輯：選擇模型",
		删除服务商: "刪除服務提供者",
		确认删除服务商: "確認刪除服務提供者",
		"将删除服务商 ${} 及其全部模型，确定吗？": "將刪除服務提供者 ${} 及其全部模型，確定嗎？",
		"已删除服务商 ${}": "已刪除服務提供者 ${}",
		"已更新模型 ${}": "已更新模型 ${}",
		编辑服务商: "編輯服務提供者",
		"编辑服务商：选择字段": "編輯服務提供者：選擇欄位",
		没有变更: "沒有變更",
		"编辑：勾选支持的思考强度": "編輯：勾選支援的思考強度",
		导出服务商: "匯出服務提供者",
		导入服务商: "匯入服務提供者",
		"导出路径（写入一个 provider 的 JSON 文件）": "匯出路徑 (寫入一個服務提供者的 JSON 檔)",
		"导入路径（含 providers 的 JSON 文件）": "匯入路徑 (含 providers 的 JSON 檔)",
		"已导出服务商 ${} 到 ${}": "已匯出服務提供者 ${} 到 ${}",
		"导出失败：${}": "匯出失敗：${}",
		"导入失败：${}": "匯入失敗：${}",
		"文件里没有 providers": "檔案裡沒有 providers",
		"服务商 ID 已存在：${}": "服務提供者 ID 已存在：${}",
		"已导入 ${} 个服务商：${}": "已匯入 ${} 個服務提供者：${}",
	},
	en: {
		"1/7 选择服务商 / Custom URL": "1/7 Select provider / Custom URL",
		"2/7 输入 Base URL (http/https)": "2/7 Enter Base URL (http/https)",
		"https://api.example.com/v1": "https://api.example.com/v1",
		"2/7 Base URL (内置服务商，可直接回车用默认)": "2/7 Base URL (built-in provider, press Enter to use default)",
		"留空使用 ${} 默认端点": "Leave empty to use ${} default endpoint",
		"解析模型列表…": "Fetching model list…",
		"解析到 ${} 个模型": "Found ${} models",
		"解析模型列表失败：${}": "Failed to fetch model list: ${}",
		"↻ 重新解析模型列表": "↻ Re-fetch model list",
		"✎ 手动输入 model ID": "✎ Enter model ID manually",
		"4/7 选择模型": "4/7 Select model",
		"重新解析到 ${} 个模型": "Re-fetched ${} models",
		"解析失败：${}": "Fetch failed: ${}",
		"4/7 选择模型 (已刷新)": "4/7 Select model (refreshed)",
		"4/7 输入 model ID": "4/7 Enter model ID",
		"例如 gpt-4o": "e.g. gpt-4o",
		"5/7 显示名称 (可选，回车跳过)": "5/7 Display name (optional, Enter to skip)",
		"6/7 API 格式": "6/7 API style",
		"3/7 API Key 来源": "3/7 API key source",
		"环境变量 $${} (推荐)": "Environment variable ${} (recommended)",
		"直接输入并写入 models.json": "Enter directly and write to models.json",
		环境变量: "Environment variable",
		"请导出 ${}=... 后使用": "Please export ${}=... then use",
		"输入 API key": "Enter API key",
		"sk-...": "sk-...",
		"7/7 上下文窗口": "7/7 Context window",
		"✓ 自动检测 ${} tokens": "✓ Auto-detected ${} tokens",
		"✎ 手动输入": "✎ Enter manually",
		"输入上下文窗口 tokens": "Enter context window tokens",
		"例如 128000": "e.g. 128000",
		"✓ 自动推断 ${}": "✓ Auto-inferred ${}",
		"7/7 推理思考强度 (默认)": "7/7 Reasoning effort (default)",
		"7/7 最大输出 tokens (回车=16384)": "7/7 Max output tokens (Enter=16384)",
		"7/7 最大输出 tokens (检测值 ${}，回车采用)": "7/7 Max output tokens (detected ${}, Enter to accept)",
		"16384": "16384",
		"高级配置（thinkingFormat / 请求头 / 价格 / 采样参数 …）":
			"Advanced options (thinkingFormat / headers / cost / sampling params …)",
		"国内中转常需设置 thinkingFormat，否则思考强度不生效。要逐项配置吗？":
			"Domestic relays often need thinkingFormat set, otherwise reasoning effort has no effect. Configure item by item?",
		"thinking 格式（api.openai.com 可留默认自动检测）":
			"thinking format (api.openai.com can keep auto-detect default)",
		"默认（Pi 按 URL 自动检测）": "Default (Pi auto-detects from URL)",
		"string-thinking — 顶层 thinking": "string-thinking — top-level thinking",
		"模型是否支持图片输入？": "Does the model support image input?",
		"text+image / 仅 text": "text+image / text only",
		"API key 用 Authorization: Bearer 发送？": "Send API key with Authorization: Bearer?",
		"大多数 OpenAI 兼容端点是；某些网关需要关掉。": "Most OpenAI-compatible endpoints do; some gateways need it off.",
		"额外请求头（格式 K:V,K:V，回车跳过）": "Extra headers (format K:V,K:V, Enter to skip)",
		"例如 X-Trace:1,Authorization:Bearer xxx": "e.g. X-Trace:1,Authorization:Bearer xxx",
		"价格 input/output/cacheRead/cacheWrite（USD/百万token，回车=全0）":
			"Cost input/output/cacheRead/cacheWrite (USD per million tokens, Enter=all 0)",
		"temperature（回车跳过）": "temperature (Enter to skip)",
		"留空=不发送": "empty=not sent",
		"top_p（回车跳过）": "top_p (Enter to skip)",
		"prompt cache 时长 short/long 秒（回车跳过）": "prompt cache duration short/long seconds (Enter to skip)",
		"例如 300,3600": "e.g. 300,3600",
		"思考級別映射（Pi級別:供應商值，逗號分隔；~ = 隱藏該級別；回車跳過）":
			"Thinking level map (Pi level:provider value, comma separated; ~ = hide that level; Enter to skip)",
		"例如 low:low,medium:medium,high:high,xhigh:~": "e.g. low:low,medium:medium,high:high,xhigh:~",
		"各思考級別的 temperature 覆蓋（級別:數值，逗號分隔；回車跳過）":
			"temperature overrides per thinking level (level:value, comma separated; Enter to skip)",
		"例如 low:0.8,high:0.2": "e.g. low:0.8,high:0.2",
		"單請求最大 bytes（回車跳過）": "Max bytes per request (Enter to skip)",
		"例如 20000000": "e.g. 20000000",
		"單訊息最大圖片數（回車跳過）": "Max images per message (Enter to skip)",
		"例如 4": "e.g. 4",
		"單請求最大圖片數（回車跳過）": "Max images per request (Enter to skip)",
		"例如 8": "e.g. 8",
		"验证模型连接…": "Verifying model connection…",
		连接验证通过: "Connection verified",
		"连接验证失败，仍要保存吗？": "Connection verification failed. Save anyway?",
		"已写入 ${} 与 ${}；/model 选择 ${}/${}": "Wrote ${} and ${}; select ${}/${} with /model",
		配置服务商: "configure provider",
		"loop-guard 已启用": "loop-guard enabled",
		"qoder-wizard: /setup-provider 配置服务商 · loop-guard 已启用":
			"qoder-wizard: /setup-provider configure provider · loop-guard enabled",
		"Qoder-style BYOK provider wizard (with model discovery + loop guard)":
			"Qoder-style BYOK provider wizard (with model discovery + loop guard)",
		"[loop-guard] 全局熔断：最近 ${} 次调用始终在 ${} 种动作间打转，已停止。":
			"[loop-guard] Global circuit breaker: last ${} calls kept cycling among ${} actions; stopped.",
		"[loop-guard] ${} 相同调用已重复 ${} 次（相同结果 ${} 次），已阻止。请换一种做法。":
			"[loop-guard] ${} identical call repeated ${} times (same result ${} times); blocked. Try a different approach.",
		"[loop-guard] ${} 连续 ${} 次相同调用（相同结果 ${} 次），注意避免无意义循环":
			"[loop-guard] ${} ${} consecutive identical calls (same result ${} times); avoid a meaningless loop",
		需要交互式终端: "setup-provider requires an interactive terminal",
		"URL 必须以 http:// 或 https:// 开头": "URL must start with http:// or https://",
		"自定义 URL ...": "Custom URL ...",
		"Ollama（本机）": "Ollama (local)",
		"☑": "☑",
		"☐": "☐",
		"批量添加：选择模型": "Batch add: select models",
		"批量：上下文窗口": "Batch: context window",
		"批量：最大输出 tokens (回车=16384)": "Batch: max output tokens (Enter=16384)",
		"批量：最大输出 tokens (检测值 ${}，回车采用)": "Batch: max output tokens (detected ${}, Enter to accept)",
		"批量：选择支持的思考强度": "Batch: select supported reasoning levels",
		"尚无服务商，请先用 /setup-provider 添加": "No providers yet. Add one with /setup-provider first.",
		"管理模型：选择服务商": "Manage models: select provider",
		查看模型列表: "View model list",
		"添加模型（向导）": "Add model (wizard)",
		批量添加模型: "Batch add models",
		"删除模型（可多选）": "Delete models (multi-select)",
		批量设置思考强度: "Batch set reasoning levels",
		返回: "Back",
		该服务商还没有模型: "This provider has no models yet",
		"模型列表（只读）": "Model list (read-only)",
		"该服务商没有 Base URL，无法解析模型列表": "This provider has no Base URL; cannot fetch the model list",
		"删除：选择模型": "Delete: select models",
		确认删除: "Confirm delete",
		"批量思考强度：选择模型": "Batch reasoning: select models",
		设置这些模型支持的思考强度: "Set the reasoning level these models support",
		选择模型: "Select model",
		"Wizard-based model manager (add / batch add / delete / batch thinking levels)":
			"Wizard-based model manager (add / batch add / delete / batch reasoning levels)",
		"qoder-wizard: /setup-provider 配置 · /manage-models 管理模型 · loop-guard 已启用":
			"qoder-wizard: /setup-provider configure · /manage-models manage models · loop-guard enabled",
		"已批量添加 ${} 个模型到 ${}": "Batch-added ${} models to ${}",
		"服务商 ${} 已不存在": "Provider ${} no longer exists",
		"管理模型：${}（${} 个）": "Manage models: ${} (${})",
		"将删除 ${} 个模型（不会删除服务商本身），确定吗？": "Delete ${} models (the provider itself is kept). Continue?",
		"已删除 ${} 个模型": "Deleted ${} models",
		"已将 ${} 个模型的思考强度设为 ${}": "Set reasoning level to ${} for ${} models",
		"已添加模型 ${} 到 ${}": "Added model ${} to ${}",
		"7/7 支持的思考强度（可多选）": "7/7 Supported reasoning levels (multi-select)",
		"批量设置：勾选支持的思考强度（可多选）": "Batch: check supported reasoning levels (multi-select)",
		重命名服务商: "Rename provider ID",
		"新的服务商 ID（英文/数字/底线/连字号）": "New provider ID (letters/digits/underscore/hyphen)",
		"服务商 ID 只能用英文、数字、底线与连字号": "Provider ID may only contain letters, digits, underscore and hyphen",
		"已将服务商 ${} 重命名为 ${}，模型引用与预设已同步；请用 /model 确认新 id":
			"Renamed provider ${} to ${}; model references and defaults updated. Confirm with /model",
		"服务商 ${} 已存在": "Provider ${} already exists",
		"☑ 批量勾选模型（空格多选）": "☑ Batch-check models (space to multi-select)",
		"4/7 批量勾选模型（可多选）": "4/7 Batch-check models (multi-select)",
		"已写入 ${} 个模型到 ${}；/model 选择 ${}/${}": "Wrote ${} models to ${}; pick ${}/${} with /model",
		"1/7 服务商 ID（英文/数字/底线/连字号）": "1/7 Provider ID (letters/digits/underscore/hyphen)",
		"服务商 ${} 已存在，请换一个 ID": "Provider ${} already exists; choose a different ID",
		"✓ 自动检测（服务商未提供，用 128K）": "✓ Auto-detect (provider did not report; use 128K)",
		"✓ 自动检测（服务商未提供，用 16384）": "✓ Auto-detect (provider did not report; use 16384)",
		"7/7 最大输出 tokens": "7/7 Max output tokens",
		"输入最大输出 tokens": "Enter max output tokens",
		"例如 16384": "e.g. 16384",
		"批量：最大输出 tokens": "Batch: max output tokens",
		编辑模型: "Edit model",
		"编辑：选择模型": "Edit: select model",
		删除服务商: "Delete provider",
		确认删除服务商: "Confirm provider delete",
		"将删除服务商 ${} 及其全部模型，确定吗？": "Delete provider ${} and all its models. Continue?",
		"已删除服务商 ${}": "Deleted provider ${}",
		"已更新模型 ${}": "Updated model ${}",
		编辑服务商: "Edit provider",
		"编辑服务商：选择字段": "Edit provider: pick field",
		没有变更: "No changes",
		"编辑：勾选支持的思考强度": "Edit: check supported reasoning levels",
		导出服务商: "Export provider",
		导入服务商: "Import provider",
		"导出路径（写入一个 provider 的 JSON 文件）": "Export path (write one provider to a JSON file)",
		"导入路径（含 providers 的 JSON 文件）": "Import path (JSON file with providers)",
		"已导出服务商 ${} 到 ${}": "Exported provider ${} to ${}",
		"导出失败：${}": "Export failed: ${}",
		"导入失败：${}": "Import failed: ${}",
		"文件里没有 providers": "No providers in the file",
		"服务商 ID 已存在：${}": "Provider ID already exists: ${}",
		"已导入 ${} 个服务商：${}": "Imported ${} providers: ${}",
	},
};

/** Translate a wizard source string (Simplified Chinese) into the active locale. */
export function tr(source: string): string;
export function tr(strings: TemplateStringsArray, ...values: unknown[]): string;
export function tr(source: string | TemplateStringsArray, ...rest: unknown[]): string {
	if (typeof source !== "string") {
		const key: string = source.join("${}");
		const translated = locale === "zh-CN" ? key : (dict[locale][key] ?? key);
		const values = rest;
		return translated.replace(/\$\{\}/g, () => String(values.shift() ?? ""));
	}
	if (locale === "zh-CN") return source;
	return dict[locale][source] ?? source;
}
