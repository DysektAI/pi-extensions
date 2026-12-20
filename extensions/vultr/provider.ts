import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "fs/promises";
import { join } from "path";
import { readStoredAuthKey } from "../_shared/agent-dir.ts";
import {
	CatalogHttpError,
	isCatalogAuthFailure,
	isDisposedRuntimeError,
	warnStaleCatalog,
	writePrivateCache,
} from "../_shared/cache-first.ts";

/**
 * Vultr Serverless Inference provider for pi — https://api.vultrinference.com
 *
 * Vultr publishes a live OpenAI-compatible model catalog at `GET /v1/models`.
 * Unlike a static models.json entry, this connector reads that catalog (including
 * its schema_version 2.4 modality, pricing, limit and capability metadata) and
 * registers `vultr` dynamically, so new models and `:free` variants appear
 * without hand-editing `models.json`.
 *
 * Catalog shape (verified live 2026-12):
 * - `{ data: VultrModel[] }`, one entry per operation (chat, speech, image, audio,
 *   embedding, ...). Chat entries have a `text` input modality and a `text` output
 *   modality; output `supported_parameters` advertises `tools`, `reasoning`,
 *   `reasoning_effort`, etc.
 * - Text input modality carries `supported_inputs.max_context_length.value` and
 *   per-token USD pricing (`prompt`, `cached_prompt`); text output carries
 *   `max_length.value` and `completion` pricing. `:free` models omit pricing.
 * - The catalog is public (no Authorization required); the API key is still
 *   resolved from auth.json / VULTR_INFERENCE_API_KEY before registering because
 *   chat requests require it. The same key is sent on the catalog fetch so a
 *   credentialed endpoint can still scope availability if Vultr changes it.
 *
 * Update model:
 * - The last-good catalog is cached at `.cache/vultr-models.json`.
 * - Fresh cache (`<= VULTR_MODELS_TTL_MS`, default 5 minutes): register
 *   immediately, refresh in the background and re-register when the catalog
 *   changes.
 * - Stale cache: await the fetch before registering so the next pi/T3 Code
 *   provider probe sees the current list (endpoint answers in well under a
 *   second), falling back to the cached list on outage.
 * - Cold cache: block on the first fetch; on failure register nothing and warn.
 * - The provider also implements pi's `refreshModels` hook so `/model` picker
 *   refreshes and `pi update --models` pull the live catalog on demand.
 *
 * Credential resolution order: `vultr` entry in the agent dir's auth.json (bare
 * string or `{ type: "api_key", key }`), then the `vultr-pool/vultr-pool` wrapper
 * when installed, then `VULTR_INFERENCE_API_KEY`. The pool wrapper registers as
 * Pi's `!bash` apiKey command so every request re-runs the pick script; the
 * catalog read runs the wrapper directly for a concrete key. A stored auth.json
 * entry takes precedence over the pool, matching Pi's credential precedence.
 */

const BASE_URL = (process.env.VULTR_BASE_URL ?? "https://api.vultrinference.com/v1").replace(/\/+$/, "");
const FETCH_TIMEOUT_MS = Number(process.env.VULTR_MODELS_TIMEOUT_MS ?? 10_000);
const CACHE_TTL_MS = Number(process.env.VULTR_MODELS_TTL_MS ?? 5 * 60_000);
const USER_AGENT = "vultr-pi/1.0";
const DEFAULT_CONTEXT = 131_072;
const POOL_WRAPPER = join("vultr-pool", "vultr-pool");

export interface VultrCredential {
	/** Registered provider apiKey: a `!bash` pool command or the literal auth/env key. */
	apiKey: string;
	/** Concrete key for catalog requests; pool credentials re-run the pick script. */
	catalogKey: () => string | undefined;
}

// Desktop hosts can resolve System32's WSL launcher before Git Bash.
const gitBash = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'bin', 'bash.exe');
const poolShell = process.platform === 'win32' && existsSync(gitBash) ? gitBash.replace(/\\/g, '/') : 'bash';

/** Use the same interpreter for catalog requests and Pi inference. */
export function poolCommand(scriptPath: string): string {
	return `!${poolShell === 'bash' ? 'bash' : `"${poolShell}"`} "${scriptPath.replace(/\\/g, "/")}"`;
}

function readPoolKey(scriptPath: string): string | undefined {
	try {
		// Bash on Windows rejects backslash paths when the wrapper resolves its own directory.
		const result = spawnSync(poolShell, [scriptPath.replace(/\\/g, "/")], { encoding: "utf8", timeout: 10_000, windowsHide: true });
		if (result.error || result.status !== 0) return undefined;
		return result.stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Resolve the provider credential source and its catalog key lookup. */
export async function resolveVultrCredential(agentDir: string): Promise<VultrCredential | undefined> {
	const stored = await readStoredAuthKey(agentDir, "vultr");
	if (stored) return { apiKey: stored, catalogKey: () => stored };
	const scriptPath = join(agentDir, POOL_WRAPPER);
	if (existsSync(scriptPath)) {
		return { apiKey: poolCommand(scriptPath), catalogKey: () => readPoolKey(scriptPath) };
	}
	const envKey = process.env.VULTR_INFERENCE_API_KEY || undefined;
	return envKey ? { apiKey: envKey, catalogKey: () => envKey } : undefined;
}

export type Modality = "text" | "image";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface VultrModality {
	type?: unknown;
	supported_inputs?: Record<string, unknown>;
	max_length?: unknown;
	supported_parameters?: Record<string, unknown>;
	pricing?: unknown;
}

export interface VultrModel {
	id: string;
	name?: string;
	created?: number;
	description?: string;
	input_modalities?: VultrModality[];
	output_modalities?: VultrModality[];
}

export interface VultrSnapshot {
	models: VultrModel[];
	fetchedAt: number;
}

export interface PiVultrModel {
	id: string;
	name: string;
	reasoning: boolean;
	thinkingLevelMap?: Record<ThinkingLevel, string | null>;
	input: Modality[];
	contextWindow: number;
	maxTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	compat: { supportsReasoningEffort: boolean; maxTokensField: "max_tokens" };
}

const DEFAULT_THINKING_LEVEL_MAP: Record<ThinkingLevel, string | null> = {
	off: "none",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionalModalityList(value: unknown): boolean {
	return value === undefined ||
		(Array.isArray(value) && value.every((entry) => isRecord(entry) && (entry.type === undefined || typeof entry.type === "string")));
}

function isCatalogModel(value: unknown): value is VultrModel {
	return isRecord(value) &&
		typeof value.id === "string" && value.id.trim() !== "" &&
		(value.name === undefined || typeof value.name === "string") &&
		(value.created === undefined || (typeof value.created === "number" && Number.isFinite(value.created))) &&
		(value.description === undefined || typeof value.description === "string") &&
		optionalModalityList(value.input_modalities) &&
		optionalModalityList(value.output_modalities);
}

/** Accepts the live `{ data: [...] }` envelope or a bare array; rejects any malformed entry. */
export function extractModels(payload: unknown): VultrModel[] {
	const entries = Array.isArray(payload) ? payload
		: isRecord(payload) && Array.isArray(payload.data) ? payload.data : undefined;
	if (!entries || !entries.every(isCatalogModel)) return [];
	return entries;
}

function textModality(modalities: VultrModality[] | undefined): VultrModality | undefined {
	return modalities?.find((modality) => modality.type === "text");
}

/** A chat model has a text input modality and a text output modality. */
export function isChatModel(model: VultrModel): boolean {
	return textModality(model.input_modalities) !== undefined &&
		textModality(model.output_modalities) !== undefined;
}

function asNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

/** USD per token → USD per million tokens, rounded to 6 decimals so comparisons stay stable. */
function perMillion(costUsd: number): number {
	return Math.round(costUsd * 1e6 * 1e6) / 1e6;
}

function priceFor(modality: VultrModality | undefined, type: "prompt" | "completion" | "cached_prompt" | "cache_write"): number | undefined {
	if (!modality || !Array.isArray(modality.pricing)) return undefined;
	for (const entry of modality.pricing) {
		if (!isRecord(entry) || entry.type !== type) continue;
		const cost = asNumber(entry.cost_usd);
		if (cost !== undefined) return perMillion(cost);
	}
	return undefined;
}

function contextWindowFor(input: VultrModality): number {
	const supportedInputs = input.supported_inputs;
	const maxContext = supportedInputs && isRecord(supportedInputs.max_context_length)
		? asNumber(supportedInputs.max_context_length.value)
		: undefined;
	return maxContext !== undefined && maxContext > 0 ? maxContext : DEFAULT_CONTEXT;
}

function maxTokensFor(output: VultrModality, contextWindow: number): number {
	const maxLength = isRecord(output.max_length) ? asNumber(output.max_length.value) : asNumber(output.max_length);
	return maxLength !== undefined && maxLength > 0 ? maxLength : contextWindow;
}

function supportedEfforts(params: Record<string, unknown>): string[] | undefined {
	const effort = params.reasoning_effort;
	if (!isRecord(effort) || !Array.isArray(effort.values)) return undefined;
	const values = effort.values.filter((value): value is string => typeof value === "string");
	return values.length > 0 ? values : undefined;
}

/**
 * Pi's thinking levels map onto Vultr's `reasoning_effort` enum. Vultr advertises
 * ultra/max/xhigh/high/medium/low/minimal; pi's highest level (`max`) intentionally
 * maps to `max` (not `ultra`). `none` is accepted on the live API even though the
 * JSON schema enum starts at `minimal`, so `off` maps to `none`. Levels omitted by
 * a model's enum are hidden (null) so pi never sends an unsupported value.
 */
export function thinkingLevelMap(efforts: string[] | undefined): Record<ThinkingLevel, string | null> {
	if (!efforts || efforts.length === 0) return { ...DEFAULT_THINKING_LEVEL_MAP };
	const allowed = new Set(efforts);
	const map: Record<ThinkingLevel, string | null> = { ...DEFAULT_THINKING_LEVEL_MAP };
	for (const level of Object.keys(map) as ThinkingLevel[]) {
		if (level === "off") {
			map.off = "none";
			continue;
		}
		if (allowed.has(level)) {
			map[level] = level;
			continue;
		}
		// If a future catalog drops "max" but keeps "ultra", still expose pi's max level.
		if (level === "max" && allowed.has("ultra")) {
			map.max = "ultra";
			continue;
		}
		map[level] = null;
	}
	return map;
}

/** Map one Vultr catalog entry to a pi chat model definition; non-chat operations return undefined. */
export function toPiModel(model: VultrModel): PiVultrModel | undefined {
	if (!isChatModel(model)) return undefined;
	const input = textModality(model.input_modalities)!;
	const output = textModality(model.output_modalities)!;
	const params = isRecord(output.supported_parameters) ? output.supported_parameters : {};
	const reasoning = Object.hasOwn(params, "reasoning") || Object.hasOwn(params, "reasoning_effort");
	const efforts = supportedEfforts(params);
	const inputTypes: Modality[] = ["text"];
	if (model.input_modalities?.some((modality) => modality.type === "image")) inputTypes.push("image");
	const contextWindow = contextWindowFor(input);
	return {
		id: model.id,
		name: model.name?.trim() || model.id,
		reasoning,
		...(reasoning ? { thinkingLevelMap: thinkingLevelMap(efforts) } : {}),
		input: inputTypes,
		contextWindow,
		maxTokens: maxTokensFor(output, contextWindow),
		cost: {
			input: priceFor(input, "prompt") ?? 0,
			output: priceFor(output, "completion") ?? 0,
			cacheRead: priceFor(input, "cached_prompt") ?? 0,
			cacheWrite: priceFor(input, "cache_write") ?? 0,
		},
		compat: {
			// Verified against the Vultr catalog schema: reasoning_effort and max_tokens are the request fields it documents.
			supportsReasoningEffort: reasoning,
			maxTokensField: "max_tokens",
		},
	};
}

export function toPiModels(models: VultrModel[]): PiVultrModel[] {
	const mapped: PiVultrModel[] = [];
	for (const model of models) {
		const piModel = toPiModel(model);
		if (piModel) mapped.push(piModel);
	}
	return mapped;
}

/** Accepts the current `{ models, fetchedAt }` cache shape and rejects anything malformed. */
export function parseSnapshot(payload: unknown): VultrSnapshot | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.models)) return undefined;
	const models = extractModels({ data: payload.models }).filter(isChatModel);
	if (models.length === 0) return undefined;
	const fetchedAt = asNumber(payload.fetchedAt);
	if (fetchedAt === undefined || fetchedAt < 0) return undefined;
	return { models, fetchedAt };
}

function withTimeout(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function fetchModels(apiKey: string | undefined, signal?: AbortSignal): Promise<VultrModel[]> {
	const headers: Record<string, string> = { "User-Agent": USER_AGENT };
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
	const response = await fetch(`${BASE_URL}/models`, { headers, signal: withTimeout(signal) });
	if (!response.ok) throw new CatalogHttpError(response.status);
	const models = extractModels(await response.json()).filter(isChatModel);
	if (models.length === 0) throw new Error("no chat models returned by Vultr");
	return models;
}

async function fetchSnapshot(apiKey: string | undefined, signal?: AbortSignal): Promise<VultrSnapshot> {
	return { models: await fetchModels(apiKey, signal), fetchedAt: Date.now() };
}

async function loadSnapshot(path: string): Promise<VultrSnapshot | undefined> {
	try {
		return parseSnapshot(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return undefined;
	}
}

async function saveSnapshot(path: string, snapshot: VultrSnapshot): Promise<void> {
	await writePrivateCache(path, snapshot);
}

/** Keep actionable diagnostics from repeating across reloads in the same process. */
const announced = new Set<string>();

function warnOnce(message: string): void {
	if (announced.has(message)) return;
	announced.add(message);
	console.warn(message);
}

function warnAuthFailure(error: unknown): void {
	const reason = error instanceof Error ? error.message : String(error);
	warnOnce(`[vultr-provider] Authentication failed (${reason}); update the vultr entry in auth.json, the vultr-pool keys, or VULTR_INFERENCE_API_KEY. Vultr models will not be listed.`);
}

function warnColdFailure(error: unknown): void {
	const reason = error instanceof Error ? error.message : String(error);
	if (isCatalogAuthFailure(error)) {
		warnAuthFailure(error);
		return;
	}
	warnOnce(`[vultr-provider] Model fetch failed (${reason}) and no cache is available; Vultr models will not be listed. Check VULTR_BASE_URL (${BASE_URL}) and network access.`);
}

function register(pi: ExtensionAPI, apiKey: string, catalogKey: () => string | undefined, snapshot: VultrSnapshot, path: string): void {
	const models = toPiModels(snapshot.models);
	if (models.length === 0) {
		pi.unregisterProvider("vultr");
		warnOnce("[vultr-provider] Catalog has no chat models; Vultr models will not be listed.");
		return;
	}
	// pi replaces the registration's live models with whatever refreshModels returns,
	// so the closure must track the latest successful list to avoid reverting them on
	// cache-only or failed refreshes.
	let current = models;
	pi.registerProvider("vultr", {
		name: "Vultr",
		baseUrl: BASE_URL,
		// A pool credential is a `!bash` command Pi resolves per request; literal auth/env keys pass through unchanged.
		apiKey,
		api: "openai-completions",
		authHeader: true,
		headers: { "User-Agent": USER_AGENT },
		models: current,
		async refreshModels(context) {
			// Offline/cache-only startup refresh keeps the models already registered by this extension.
			if (context?.allowNetwork === false || context?.signal?.aborted) return current;
			try {
				const fresh = await fetchSnapshot(catalogKey(), context.signal);
				await saveSnapshot(path, fresh);
				current = toPiModels(fresh.models);
				return current;
			} catch (error) {
				if (!isDisposedRuntimeError(error)) warnStaleCatalog("vultr-provider", error);
				return current;
			}
		},
	});
}

async function refreshInBackground(pi: ExtensionAPI, apiKey: string, catalogKey: () => string | undefined, path: string, previous: VultrSnapshot): Promise<void> {
	try {
		const fresh = await fetchSnapshot(catalogKey());
		await saveSnapshot(path, fresh);
		if (JSON.stringify(fresh.models) !== JSON.stringify(previous.models)) register(pi, apiKey, catalogKey, fresh, path);
	} catch (error) {
		try {
			if (isDisposedRuntimeError(error)) return;
			if (isCatalogAuthFailure(error)) {
				pi.unregisterProvider("vultr");
				warnAuthFailure(error);
				return;
			}
			warnStaleCatalog("vultr-provider", error);
		} catch {
			// A reloaded extension's API is inactive; nothing is left to update.
		}
	}
}

export async function vultrProvider(pi: ExtensionAPI, agentDir: string): Promise<{ refresh?: Promise<void> }> {
	const path = join(agentDir, ".cache", "vultr-models.json");
	const credential = await resolveVultrCredential(agentDir);
	if (!credential) {
		warnOnce(
			"[vultr-provider] No API key found — set VULTR_INFERENCE_API_KEY, add a `vultr` entry to ~/.pi/agent/auth.json, or add keys to ~/.pi/agent/vultr-pool/keys.txt. Vultr models will not be listed.",
		);
		return {};
	}
	const { apiKey, catalogKey } = credential;
	if (!catalogKey()) {
		warnOnce(
			"[vultr-provider] The Vultr pool has no usable key — add one to ~/.pi/agent/vultr-pool/keys.txt. Vultr models will not be listed.",
		);
		return {};
	}

	const cached = await loadSnapshot(path);
	if (cached) {
		if (Date.now() - cached.fetchedAt > CACHE_TTL_MS && Number.isFinite(CACHE_TTL_MS)) {
			try {
				const fresh = await fetchSnapshot(catalogKey());
				await saveSnapshot(path, fresh);
				register(pi, apiKey, catalogKey, fresh, path);
				return {};
			} catch (error) {
				if (isCatalogAuthFailure(error)) {
					pi.unregisterProvider("vultr");
					warnAuthFailure(error);
					return {};
				}
				register(pi, apiKey, catalogKey, cached, path);
				warnStaleCatalog("vultr-provider", error);
				return {};
			}
		}
		register(pi, apiKey, catalogKey, cached, path);
		return { refresh: refreshInBackground(pi, apiKey, catalogKey, path, cached) };
	}

	try {
		const fresh = await fetchSnapshot(catalogKey());
		await saveSnapshot(path, fresh);
		register(pi, apiKey, catalogKey, fresh, path);
	} catch (error) {
		warnColdFailure(error);
	}
	return {};
}
