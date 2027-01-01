/**
 * TokenRouter Provider Extension for Pi
 *
 * Registers https://api.tokenrouter.com/v1 as a multi-API provider
 * with dynamically fetched models. TokenRouter is an intelligent LLM routing
 * platform that routes requests across OpenAI, Anthropic, Google, DeepSeek,
 * Qwen, Moonshot, Z-AI, MiniMax, xAI, and more.
 *
 * Most models speak the OpenAI wire API, but Claude ids served only via
 * TokenRouter's Anthropic endpoint are registered as `anthropic-messages`
 * (see `isAnthropicOnlyModel` in ./tokenrouter/pure.ts): sending them OpenAI
 * `reasoning_effort` makes TokenRouter emit legacy `thinking.enabled`, which
 * current Claude generations reject.
 *
 * Auth resolution order:
 * 1. `tokenrouter` entry in the agent dir's auth.json (PI_CODING_AGENT_DIR or ~/.pi/agent)
 * 2. installed `tokenrouter-pool/tokenrouter-pool` wrapper, when present
 * 3. TOKENROUTER_API_KEY environment variable
 *
 * The pool wrapper registers as Pi's `!bash` apiKey command so every request
 * re-runs the pick script. The catalog read runs the wrapper directly for a
 * concrete key, then registers that command so discovery and chat stay in sync.
 *
 * When none is set, the provider is skipped entirely. There is deliberately no
 * curated offline fallback: with no cache and no network, zero models register
 * and one warning explains why (no invented catalog entries).
 *
 * Resilience: never throws. The last-known model list cached on disk registers
 * immediately and a background fetch replaces it (see _shared/cache-first.ts),
 * so startup never waits on TokenRouter once a cache exists. The cache is written with 0600 because a catalog fetch requires
 * sending the API key and catalog contents can be sensitive.
 *
 * Model metadata (reasoning support, image input, context window, thinking
 * levels) is derived by the pure helpers in ./tokenrouter/pure.ts so it can be
 * unit tested without the extension runtime.
 *
 * @see https://docs.tokenrouter.io
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, writeFile } from "fs/promises";
import { dirname, join } from "path";

import { resolveAgentDir } from "./_shared/agent-dir.ts";
import { type CacheFirstResult, nonEmpty, registerCacheFirst, warnStaleCatalog } from "./_shared/cache-first.ts";
import { resolvePoolCredential } from "./_shared/pool-credential.ts";
import { extractModels, isServableModel, type TokenRouterModel, toPiModel } from "./tokenrouter/pure.ts";

const BASE_URL = "https://api.tokenrouter.com/v1";
const FETCH_TIMEOUT_MS = 10000;

// Pi's own resolution: PI_CODING_AGENT_DIR with ~ expansion, empty means default.
const authPath = (): string => join(resolveAgentDir(), "auth.json");

function cachePath(): string {
	return join(resolveAgentDir(), ".cache", "tokenrouter-models.json");
}

async function fetchModels(apiKey: string): Promise<TokenRouterModel[]> {
	const response = await fetch(`${BASE_URL}/models`, {
		headers: { Authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!response.ok) {
		const hint = response.status === 401
			? `; update the tokenrouter entry in ${authPath()}, the tokenrouter-pool keys, or TOKENROUTER_API_KEY`
			: "";
		throw Object.assign(new Error(`HTTP ${response.status}${hint}`), { status: response.status });
	}
	const models = extractModels(await response.json()).filter(isServableModel);
	if (models.length === 0) throw new Error("no servable models returned for this key");
	return models;
}

/** Best-effort cache write; never throws (a cache failure must not break pi). */
async function writeCache(models: TokenRouterModel[]): Promise<void> {
	try {
		const path = cachePath();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, JSON.stringify(models), { encoding: "utf8", mode: 0o600 });
	} catch {
		/* cache is best-effort */
	}
}

async function loadCache(): Promise<TokenRouterModel[]> {
	try {
		const content = await readFile(cachePath(), "utf8");
		return extractModels(JSON.parse(content)).filter(isServableModel);
	} catch {
		return [];
	}
}

function register(pi: ExtensionAPI, apiKey: string, models: TokenRouterModel[]): void {
	// A pool credential is a `!bash` command Pi resolves per request; literal
	// auth/env keys pass through unchanged. Catalog fetches call catalogKey() so
	// rotated pool keys stay in sync with the command registered here.
	pi.registerProvider("tokenrouter", {
		name: "TokenRouter",
		baseUrl: BASE_URL,
		apiKey,
		api: "openai-completions",
		authHeader: true,
		models: models.map(toPiModel),
	});
}

const isAuthFailure = (error: unknown): boolean => [401, 403].includes((error as { status?: number }).status ?? 0);

export default async function tokenrouterProvider(pi: ExtensionAPI): Promise<CacheFirstResult> {
	const agentDir = resolveAgentDir();
	const credential = await resolvePoolCredential(agentDir, "tokenrouter", "TOKENROUTER_API_KEY");
	if (!credential) {
		console.warn(
			`[tokenrouter-provider] No API key found — set TOKENROUTER_API_KEY, add a \`tokenrouter\` entry to ${authPath()}, or add keys to ${join(agentDir, "tokenrouter-pool", "keys.txt")}. TokenRouter models will not be listed.`,
		);
		return {};
	}
	const { apiKey, catalogKey } = credential;
	if (!catalogKey()) {
		console.warn(
			`[tokenrouter-provider] The TokenRouter pool has no usable key — add one to ${join(agentDir, "tokenrouter-pool", "keys.txt")}. TokenRouter models will not be listed.`,
		);
		return {};
	}

	return registerCacheFirst({
		loadCache: async () => nonEmpty(await loadCache()),
		fetchFresh: () => {
			const key = catalogKey();
			if (!key) throw new Error("TokenRouter pool has no usable key");
			return fetchModels(key);
		},
		saveCache: writeCache,
		register: (models) => register(pi, apiKey, models),
		onColdFailure: (error) => {
			const reason = error instanceof Error ? error.message : String(error);
			console.warn(
				`[tokenrouter-provider] Model fetch failed (${reason}) and no cache is available. Check the base URL (${BASE_URL}) and that the key is valid.`,
			);
		},
		onRefreshFailure: (error) => {
			if (!isAuthFailure(error)) return warnStaleCatalog("tokenrouter-provider", error);
			pi.unregisterProvider("tokenrouter");
			console.warn(`[tokenrouter-provider] Authentication failed (${(error as Error).message}). TokenRouter models will not be listed.`);
		},
	});
}
