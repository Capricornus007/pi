import { join } from "node:path";
import { getDocsPath } from "../config.ts";
import { t } from "./i18n/index.ts";

const UNKNOWN_PROVIDER = "unknown";

export function getProviderLoginHelp(): string {
	return [
		t("Use /login to log into a provider via OAuth or API key. See:"),
		`  ${join(getDocsPath(), "providers.md")}`,
		`  ${join(getDocsPath(), "models.md")}`,
	].join("\n");
}

export function formatNoModelsAvailableMessage(): string {
	return t`No models available. ${getProviderLoginHelp()}`;
}

export function formatNoModelSelectedMessage(): string {
	return `No model selected.\n\n${getProviderLoginHelp()}\n\nThen use /model to select a model.`;
}

export function formatNoApiKeyFoundMessage(provider: string): string {
	const providerDisplay = provider === UNKNOWN_PROVIDER ? t("the selected model") : provider;
	return t`No API key found for ${providerDisplay}.\n\n${getProviderLoginHelp()}`;
}
