// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Tests intentionally assert literal interpolation markers.
import { describe, expect, it } from "vitest";
import {
	detectLocale,
	getLocale,
	normalizeLocale,
	registerDictionary,
	SUPPORTED_LOCALES,
	setLocale,
	t,
} from "../../../src/core/i18n/index.ts";

describe("i18n locale normalization", () => {
	it("maps Chinese locales to the two built-in catalogs", () => {
		expect(normalizeLocale("zh-TW")).toBe("zh-Hant-TW");
		expect(normalizeLocale("zh_Hant_TW")).toBe("zh-Hant-TW");
		expect(normalizeLocale("zh_TW.UTF-8")).toBe("zh-Hant-TW");
		expect(normalizeLocale("zh-HK")).toBe("zh-Hant-TW");
		expect(normalizeLocale("zh-CN")).toBe("zh-CN");
		expect(normalizeLocale("zh-Hans")).toBe("zh-CN");
		expect(normalizeLocale("zh_CN.UTF-8")).toBe("zh-CN");
		expect(normalizeLocale("zh")).toBe("zh-CN");
	});

	it("falls back to English for unknown locales", () => {
		expect(normalizeLocale("en")).toBe("en");
		expect(normalizeLocale("en-US")).toBe("en");
		expect(normalizeLocale("fr-FR")).toBe("en");
		expect(normalizeLocale(undefined)).toBe("en");
		expect(normalizeLocale("")).toBe("en");
	});

	it("detects locale with PI_LANG priority", () => {
		expect(detectLocale({ PI_LANG: "zh-TW", LANG: "en_US.UTF-8" })).toBe("zh-Hant-TW");
		expect(detectLocale({ LANG: "zh_CN.UTF-8" })).toBe("zh-CN");
		expect(detectLocale({ LC_ALL: "zh_TW.UTF-8", LANG: "en" })).toBe("zh-Hant-TW");
		expect(detectLocale({})).toBe("en");
	});

	it("exposes the supported catalog list", () => {
		expect(SUPPORTED_LOCALES).toEqual(["en", "zh-Hant-TW", "zh-CN"]);
	});
});

describe("i18n translation", () => {
	it("returns the source verbatim in English mode (zero behaviour change)", () => {
		setLocale("en");
		expect(t("Open settings menu")).toBe("Open settings menu");
		expect(t("Thinking level: ${level}", { level: "high" })).toBe("Thinking level: high");
	});

	it("translates with named params and falls back for untranslated strings", () => {
		registerDictionary("zh-Hant-TW", {
			"Open settings menu": "開啟設定選單",
			"Thinking level: ${level}": "思考強度：${level}",
		});
		setLocale("zh-Hant-TW");
		expect(getLocale()).toBe("zh-Hant-TW");
		expect(t("Open settings menu")).toBe("開啟設定選單");
		expect(t("Thinking level: ${level}", { level: "高" })).toBe("思考強度：高");
		// untranslated -> original English
		expect(t("some untranslated string")).toBe("some untranslated string");
	});

	it("supports tagged templates with interpolated values", () => {
		registerDictionary("zh-CN", { "Model: ${}": "模型：${}" });
		setLocale("zh-CN");
		const id = "gpt-4";
		expect(t`Model: ${id}`).toBe("模型：gpt-4");
		// missing translation -> English template with values intact
		expect(t`Unknown ${id}`).toBe("Unknown gpt-4");
	});

	it("leaves unmatched ${name} placeholders intact when params are absent", () => {
		setLocale("en");
		expect(t("Level: ${level}")).toBe("Level: ${level}");
	});
});
