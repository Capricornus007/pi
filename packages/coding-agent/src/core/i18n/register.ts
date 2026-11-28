/**
 * Side-effect module: registers every built-in translation catalog.
 * Imported once from the CLI setup path so catalogs are available before any
 * user-visible string is rendered.
 */
import { registerDictionary } from "./index.ts";
import zhCN from "./locales/zh-CN.ts";
import zhHantTW from "./locales/zh-Hant-TW.ts";

registerDictionary("zh-Hant-TW", zhHantTW);
registerDictionary("zh-CN", zhCN);
