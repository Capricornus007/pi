/**
 * Test helper for resolving API keys from ~/.pi/agent/auth.json
 *
 * Supports both API key and OAuth credentials.
 * OAuth tokens are automatically refreshed if expired and saved back to auth.json.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import type { OAuthCredentials } from "../src/auth/types.ts";
import { builtinProviders, getBuiltinModel } from "../src/providers/all.ts";

/** Model the generic provider probe uses: every builtin provider has it. */
const DEFAULT_PROBE_MODEL = "claude-sonnet-4-6";

const AUTH_PATH = join(homedir(), ".pi", "agent", "auth.json");

type ApiKeyCredential = {
	type: "api_key";
	key: string;
};

type OAuthCredentialEntry = {
	type: "oauth";
} & OAuthCredentials;

type AuthCredential = ApiKeyCredential | OAuthCredentialEntry;

type AuthStorage = Record<string, AuthCredential>;

function loadAuthStorage(): AuthStorage {
	if (!existsSync(AUTH_PATH)) {
		return {};
	}
	try {
		const content = readFileSync(AUTH_PATH, "utf-8");
		return JSON.parse(content);
	} catch {
		return {};
	}
}

function saveAuthStorage(storage: AuthStorage): void {
	const configDir = dirname(AUTH_PATH);
	if (!existsSync(configDir)) {
		mkdirSync(configDir, { recursive: true, mode: 0o700 });
	}
	writeFileSync(AUTH_PATH, JSON.stringify(storage, null, 2), "utf-8");
	chmodSync(AUTH_PATH, 0o600);
}

/**
 * Resolve API key for a provider from ~/.pi/agent/auth.json
 *
 * For API key credentials, returns the key directly.
 * For OAuth credentials, returns the access token (refreshing if expired and saving back).
 *
 */
export async function resolveApiKey(provider: string): Promise<string | undefined> {
	const storage = loadAuthStorage();
	const entry = storage[provider];

	if (!entry) return undefined;

	if (entry.type === "api_key") {
		return entry.key;
	}

	if (entry.type === "oauth") {
		const oauth = builtinProviders().find((candidate) => candidate.id === provider)?.auth.oauth;
		if (!oauth) return undefined;
		let credential = entry;
		try {
			if (Date.now() >= credential.expires) {
				credential = await oauth.refresh(credential, new AbortController().signal);
			}
		} catch (error) {
			console.log(JSON.stringify(error));
			return undefined;
		}
		storage[provider] = credential;
		saveAuthStorage(storage);
		return (await oauth.toAuth(credential)).apiKey;
	}

	return undefined;
}

/**
 * Probe whether the current Codex credential can actually use a given model.
 *
 * A token may exist (ChatGPT OAuth) while the account lacks that model's
 * entitlement; OpenAI then answers every request with
 * "The '<model>' model is not supported when using Codex with a ChatGPT account".
 * Live E2E suites gate on this probe exactly as they gate on the key's presence,
 * so a credential without entitlement skips instead of failing.
 */
const codexAvailabilityCache = new Map<string, Promise<boolean>>();

export function codexModelAvailable(model: string): Promise<boolean> {
	const cached = codexAvailabilityCache.get(model);
	if (cached) return cached;
	const probe = (async () => {
		const token = await resolveApiKey("openai-codex");
		if (!token) return false;
		try {
			const { complete } = await import("../src/compat.ts");
			// The caller names a model id the caller knows exists; the catalog type is a closed union.
			const target = getBuiltinModel("openai-codex", model as never);
			const response = await complete(
				target,
				{
					systemPrompt: "Reply with exactly: ok",
					messages: [{ role: "user", content: "Reply with exactly: ok", timestamp: Date.now() }],
				},
				{ apiKey: token, maxTokens: 16 },
			);
			return response.stopReason !== "error";
		} catch {
			return false;
		}
	})();
	codexAvailabilityCache.set(model, probe);
	return probe;
}

/**
 * Probe whether a provider credential can currently be used at all.
 *
 * Some live services refuse every request with an account-level problem that no
 * test can fix (Radius answers 403 "has updated its Terms of Service" until an
 * owner accepts them). E2E suites gate on this the same way they gate on a key's
 * presence, so such an outage skips instead of failing.
 */
const providerAvailability = new Map<string, Promise<boolean>>();

export function providerReachable(provider: string, fallbackEnvKey?: string): Promise<boolean> {
	const cacheKey = `${provider}:${fallbackEnvKey ?? ""}`;
	const cached = providerAvailability.get(cacheKey);
	if (cached) return cached;
	const probe = (async () => {
		const key = fallbackEnvKey ? process.env[fallbackEnvKey] : undefined;
		const token = key ?? (await resolveApiKey(provider));
		if (!token) return false;
		try {
			const { complete } = await import("../src/compat.ts");
			const target = getBuiltinModel(provider as never, DEFAULT_PROBE_MODEL as never);
			const response = await complete(
				target,
				{
					systemPrompt: "Reply with exactly: ok",
					messages: [{ role: "user", content: "Reply with exactly: ok", timestamp: Date.now() }],
				},
				{ apiKey: token, maxTokens: 16 },
			);
			return response.stopReason !== "error";
		} catch {
			return false;
		}
	})();
	providerAvailability.set(cacheKey, probe);
	return probe;
}
