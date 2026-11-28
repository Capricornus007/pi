// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Translation keys use ${} as an intentional interpolation marker.
/**
 * Minimal i18n layer for the Pi CLI.
 *
 * Design goals:
 * - English is the base language. `t()` returns the source string verbatim when
 *   the active locale is English, so there is zero behavioural change on the
 *   default path.
 * - Translation catalogs are plain `Record<string, string>` maps keyed by the
 *   exact English source string (or, for tagged templates, the source template
 *   with `${}` placeholders).
 * - No external translation service runs at runtime. All catalogs ship with the
 *   package and were authored by hand.
 */

export type Locale = "en" | "zh-Hant-TW" | "zh-CN";

export const SUPPORTED_LOCALES: readonly Locale[] = ["en", "zh-Hant-TW", "zh-CN"] as const;

type Dictionary = Record<string, string>;

const dictionaries: Partial<Record<Locale, Dictionary>> = {};

let currentLocale: Locale = "en";

/** Register (or replace) a translation catalog for a locale. */
export function registerDictionary(locale: Locale, dict: Dictionary): void {
	dictionaries[locale] = dict;
}

/**
 * Normalize an arbitrary locale tag to one of the supported locales.
 * - `zh-TW`, `zh-Hant`, `zh_TW.UTF-8`, `zh-Hant-HK` -> `zh-Hant-TW`
 * - `zh-CN`, `zh-Hans`, `zh`, `zh_CN.UTF-8` -> `zh-CN`
 * - anything else -> `en`
 */
export function normalizeLocale(input: string | undefined | null): Locale {
	if (!input) return "en";
	const tag = input
		.trim()
		.replace(/_/g, "-")
		.replace(/\..*$/, "") // strip codeset: zh_TW.UTF-8 -> zh-tw
		.replace(/@.*$/, "") // strip modifier: zh_CN@euro -> zh-cn
		.toLowerCase();
	if (tag === "en" || tag.startsWith("en-")) return "en";
	if (tag.startsWith("zh")) {
		if (
			tag.includes("hant") ||
			tag.includes("-tw") ||
			tag === "zh-tw" ||
			tag.includes("-hk") ||
			tag.includes("-mo")
		) {
			return "zh-Hant-TW";
		}
		return "zh-CN";
	}
	return "en";
}

/** Detect the locale from the environment: PI_LANG > LC_ALL > LANG > LANGUAGE. */
export function detectLocale(env: NodeJS.ProcessEnv = process.env): Locale {
	const candidate = env.PI_LANG || env.LC_ALL || env.LANG || env.LANGUAGE;
	return normalizeLocale(candidate);
}

/** Set the active locale. Unknown tags fall back to English. */
export function setLocale(locale: string | Locale): Locale {
	currentLocale = normalizeLocale(locale);
	return currentLocale;
}

/** Get the active locale. */
export function getLocale(): Locale {
	return currentLocale;
}

/** Initialize the active locale from the environment. Returns the resolved locale. */
export function initLocale(env: NodeJS.ProcessEnv = process.env): Locale {
	return setLocale(detectLocale(env));
}

function lookup(key: string): string {
	if (currentLocale === "en") return key;
	return dictionaries[currentLocale]?.[key] ?? key;
}

/**
 * Translate a string. Two call forms:
 *
 *   t("Thinking level: ${level}", { level: "high" })  // named ${name} params
 *   t`Model: ${id}`                                    // tagged template
 */
export function t(strings: TemplateStringsArray, ...values: unknown[]): string;
export function t(source: string, params?: Record<string, string | number | boolean>): string;
export function t(source: TemplateStringsArray | string, ...rest: unknown[]): string {
	if (Array.isArray(source)) {
		// Tagged template: key is the raw template with `${}` placeholders.
		const key = source.join("${}");
		const values = rest;
		return lookup(key).replace(/\$\{\}/g, () => String(values.shift() ?? ""));
	}
	// Plain string with optional named ${name} interpolation.
	const key = source as string;
	const params = rest[0] as Record<string, string | number | boolean> | undefined;
	return lookup(key).replace(/\$\{(\w+)\}/g, (match, name: string) => {
		if (!params || !Object.hasOwn(params, name)) return match;
		return String(params[name]);
	});
}
