import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFile } from "fs/promises";
import { join } from "path";
import { readAuthKey } from "../_shared/agent-dir.ts";
import {
	CatalogHttpError,
	isCatalogAuthFailure,
	isDisposedRuntimeError,
	warnStaleCatalog,
	writePrivateCache,
} from "../_shared/cache-first.ts";

/**
 * Morph (Morphllm) provider for pi — https://morphllm.com
 *
 * Morph serves open-weight "Fast Models" (Kimi K3.1 Pro, GLM-5.3, GLM-5.3-Flash,
 * DeepSeek V4.1 Flash, Amazon Ergo, Qwen4 35B A3B) plus specialized tool models
 * (Fast Apply v3, Compact, WarpGrep, Transcribe) over an OpenAI-compatible API
 * at https://api.morphllm.com/v1.
 *
 * Two sources of truth, fetched in parallel at startup and cached together:
 * 1. `GET /v1/models` (authenticated) — which model IDs this key may address.
 * 2. `GET https://www.morphllm.com/api/models/json?prices=list` (public) — names,
 *    context windows, output caps, input modalities and per-Mtok list prices.
 *    `/v1/models` carries none of that, so prices must never come from a
 *    hardcoded table alone (that table drifted: GLM-5.3 was 1.19/3.74 in code
 *    while the feed and invoices said 1.68/5.28).
 *
 * MODEL_META is therefore a *classification* table, not a price list: it records
 * which IDs are chat agents, their curated display name, input modalities, which
 * `reasoning_effort` values the live API rejects, and whether an ID needs
 * organization approval. Its prices are a last-resort snapshot for offline use,
 * refreshed from the feed above (snapshot taken 2026-12).
 *
 * What gets registered:
 * - Curated chat models present in the catalog. Privileged (approval-gated)
 *   models are skipped unless MORPH_INCLUDE_PRIVILEGED=1, because an unapproved
 *   key gets HTTP 403 on every request.
 * - Uncurated IDs need both explicit list pricing and tool-call support. This
 *   skips unpriced provider aliases (`kimi-latest`, `deepseek-flash-latest`,
 *   `deepseek/deepseek-v4-flash*`) that
 *   silently re-point at a new model and would break cost accounting, and
 *   unpriced latency tiers (`morph-dsv41flash-1017-fast`, `-1017-ultrafast`)
 *   whose per-token rate is unpublished. Set MORPH_INCLUDE_UNVERIFIED=1 to list
 *   them anyway; Pi requires numeric costs, so unavailable prices are represented
 *   by zero placeholders and an explicit "unverified pricing" name suffix.
 *   Only IDs whose catalog entry advertises tool calling are eligible, which
 *   keeps Fast Apply / Compact / WarpGrep / Transcribe / `auto` out of `/model`.
 *
 * Auth: the key that successfully fetched the catalog is the one registered for
 * chat, so discovery and requests stay consistent. `readAuthKey` checks
 * `auth.json` first (`{"morph": {"type": "api_key", "key": "sk-..."}}` or a bare
 * string), then `$MORPH_API_KEY`.
 *
 * Resilience:
 * - The last-known snapshot cached on disk registers immediately and a
 *   background fetch replaces it; a pricing-only failure retains cached rates
 *   (estimates), while authenticated discovery still refreshes. Only a cold
 *   cache waits for the network. A rejected key withdraws the provider.
 * - If neither the fetch nor the cache yields a catalog, a curated fallback
 *   list is registered so the provider stays usable.
 *
 * Live-verified against api.morphllm.com (2026-12):
 * - streaming works with stream_options.include_usage (usage on final chunk)
 * - reasoning_effort: GLM/DeepSeek/Ergo/Qwen4 accept none|minimal|low|medium|
 *   high|xhigh|max; the Kimi family rejects `minimal` (HTTP 400); Qwen4 also
 *   rejects `none`. Rejections are recorded per model in MODEL_META.rejects.
 * - OpenAI function tool calling works (finish_reason "tool_calls")
 * - max_tokens up to 32768 accepted; generation is capped there, so pi requests
 *   32768 even though the feed advertises a larger max output length
 * - session affinity: x-session-id / x-client-request-id headers + OpenAI
 *   prompt_cache_key are honored for automatic prefix caching
 * - catalog IDs prefixed `deepseek/…` and the `-latest` aliases resolve to a
 *   Fast Model and bill at that model's rates
 */

const BASE_URL = (process.env.MORPH_BASE_URL ?? "https://api.morphllm.com/v1").replace(/\/+$/, "");
const PRICING_URL = process.env.MORPH_PRICING_URL ?? "https://www.morphllm.com/api/models/json?prices=list";
const FETCH_TIMEOUT_MS = Number(process.env.MORPH_MODELS_TIMEOUT_MS ?? 10000);
const USER_AGENT = "morph-pi/1.1";

/** Generation cap observed on the fleet; the feed's output length is the model ceiling, not a served budget. */
const MAX_OUTPUT_CAP = 32_768;
const DEFAULT_CONTEXT = 1_048_576;

export type Modality = "text" | "image";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface CatalogModel {
	id: string;
	name?: string;
	owned_by?: string;
	supported_parameters?: string[];
}

/** Normalized pricing row: USD per million tokens plus the limit/modality facts the catalog omits. */
export interface PriceInfo {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	contextWindow?: number;
	maxTokens?: number;
	inputTypes?: Modality[];
	reasoning?: boolean;
}

export interface PricingRow extends PriceInfo {
	id: string;
}

export type PricingIndex = Readonly<Record<string, PriceInfo>>;

export interface Snapshot {
	models: CatalogModel[];
	pricing: PricingRow[];
}

/** Curated, non-price facts per model id. */
interface ModelMeta {
	name: string;
	/** $/Mtok snapshot used only when the pricing feed has no row for this id. */
	pricing: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
	contextWindow?: number;
	inputTypes?: Modality[];
	/** reasoning_effort values the live API rejects for this model (verified by probing). */
	rejects?: ThinkingLevel[];
	/** Requires organization approval; an unapproved key gets HTTP 403. */
	privileged?: boolean;
}

// Prices below mirror https://www.morphllm.com/api/models/json?prices=list (2026-12);
// the feed is authoritative and overrides every value here when reachable.
const MODEL_META: Record<string, ModelMeta> = {
	// --- Fast Models (docs.morphllm.com/sdk/components/fast-models) ---
	"morph-kimik31": {
		name: "Kimi K3.1 Pro",
		pricing: { input: 2.5, output: 14.0, cacheRead: 0.29 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
		rejects: ["minimal"],
	},
	"morph-kimik3": {
		name: "Kimi K3 2.8T",
		pricing: { input: 2.5, output: 14.0, cacheRead: 0.29 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
		rejects: ["minimal"],
	},
	"morph-kimik3-fast": {
		name: "Kimi K3 2.8T (latency-tuned)",
		pricing: { input: 6.0, output: 22.5, cacheRead: 0.6 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
		rejects: ["minimal"],
	},
	"morph-glm53-744b": {
		name: "GLM-5.3 744B",
		pricing: { input: 1.68, output: 5.28, cacheRead: 0.312 },
		contextWindow: DEFAULT_CONTEXT,
	},
	"morph-glm52-744b": {
		name: "GLM-5.2 744B",
		pricing: { input: 1.68, output: 5.28, cacheRead: 0.312 },
		contextWindow: DEFAULT_CONTEXT,
	},
	"morph-glm53flash": {
		name: "GLM-5.3-Flash",
		pricing: { input: 0.18, output: 0.6, cacheRead: 0.036 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
	},
	"morph-dsv41flash": {
		name: "DeepSeek V4.1 Flash",
		pricing: { input: 0.12, output: 0.8, cacheRead: 0.008 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
	},
	"morph-dsv41flash-1214": {
		name: "DeepSeek V4.1 Flash 1214",
		pricing: { input: 0.12, output: 0.8, cacheRead: 0.008 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
	},
	"morph-dsv41flash-1017": {
		name: "DeepSeek V4.1 Flash 1017",
		pricing: { input: 0.12, output: 0.8, cacheRead: 0.008 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
	},
	"morph-dsv4flash": {
		name: "DeepSeek V4 Flash",
		pricing: { input: 0.141953125, output: 0.399625, cacheRead: 0.0359375 },
		contextWindow: DEFAULT_CONTEXT,
	},
	"morph-dsv4flash-0731": {
		name: "DeepSeek V4 Flash 0731",
		pricing: { input: 0.141953125, output: 0.399625, cacheRead: 0.0359375 },
		contextWindow: DEFAULT_CONTEXT,
	},
	"morph-ergo": {
		name: "Amazon Ergo",
		pricing: { input: 1.0, output: 3.0, cacheRead: 0.03 },
		contextWindow: DEFAULT_CONTEXT,
	},
	"morph-qwen4-35b-a3b": {
		name: "Qwen4 35B A3B",
		pricing: { input: 0.06, output: 0.36, cacheRead: 0.003 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
		rejects: ["off", "minimal"],
	},
	// --- Approval-gated variants (HTTP 403 without organization approval) ---
	"morph-dsv41flash-abliterated": {
		name: "DeepSeek V4.1 Flash Abliterated",
		pricing: { input: 0.3, output: 1.2, cacheRead: 0.03 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
		privileged: true,
	},
	"morph-dsv41flash-1214-abliterated": {
		name: "DeepSeek V4.1 Flash 1214 Abliterated",
		pricing: { input: 0.3, output: 1.2, cacheRead: 0.03 },
		contextWindow: DEFAULT_CONTEXT,
		inputTypes: ["text", "image"],
		privileged: true,
	},
	"morph-kimik3-abliterated": {
		name: "Kimi K3.1 Pro Abliterated",
		pricing: { input: 5.0, output: 28.0, cacheRead: 0.58 },
		contextWindow: DEFAULT_CONTEXT,
		rejects: ["minimal"],
		privileged: true,
	},
	"morph-ergo-abliterated": {
		name: "Amazon Ergo Abliterated",
		pricing: { input: 2.0, output: 6.0, cacheRead: 0.06 },
		contextWindow: DEFAULT_CONTEXT,
		privileged: true,
	},
};

/** Curated list registered when neither the network nor the cache yields a catalog. */
const FALLBACK_META_IDS = [
	"morph-kimik31",
	"morph-kimik3",
	"morph-glm53-744b",
	"morph-glm53flash",
	"morph-dsv41flash",
	"morph-ergo",
	"morph-qwen4-35b-a3b",
];

const DEFAULT_EFFORT_MAP: Record<ThinkingLevel, string | null> = {
	off: "none",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

export interface IncludeOptions {
	includeUnverified: boolean;
	includePrivileged: boolean;
}

export const DEFAULT_INCLUDE: IncludeOptions = { includeUnverified: false, includePrivileged: false };

/** `MORPH_INCLUDE_*` flags: unset/0/false disables, anything else enables. */
function envFlag(name: string): boolean {
	const raw = process.env[name];
	if (raw === undefined) return false;
	const value = raw.trim().toLowerCase();
	return value !== "" && value !== "0" && value !== "false" && value !== "no" && value !== "off";
}

export function readIncludeOptions(): IncludeOptions {
	return { includeUnverified: envFlag("MORPH_INCLUDE_UNVERIFIED"), includePrivileged: envFlag("MORPH_INCLUDE_PRIVILEGED") };
}

function parseCatalog(payload: unknown): CatalogModel[] | undefined {
	const entries = Array.isArray(payload) ? payload
		: payload && typeof payload === "object" && "data" in payload && Array.isArray(payload.data)
			? payload.data : undefined;
	if (!entries || !entries.every((entry) => entry && typeof entry === "object" &&
		typeof entry.id === "string" && entry.id.trim().length > 0 &&
		(entry.name === undefined || typeof entry.name === "string"))) return undefined;
	return entries.map(({ id, name, supported_parameters }) => ({
		id,
		...(name === undefined ? {} : { name }),
		...(Array.isArray(supported_parameters)
			? { supported_parameters: supported_parameters.filter((p: unknown): p is string => typeof p === "string") }
			: {}),
	}));
}

export function extractModels(payload: unknown): CatalogModel[] {
	return parseCatalog(payload) ?? [];
}

interface ModalityEntry {
	type?: unknown;
	pricing?: unknown;
	supported_inputs?: unknown;
	max_length?: unknown;
	supported_parameters?: unknown;
}

function asModalities(value: unknown): ModalityEntry[] {
	return Array.isArray(value) ? value.filter((entry): entry is ModalityEntry => !!entry && typeof entry === "object") : [];
}

function asNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

/** Prices are finite non-negative amounts; limits are positive integer token counts. */
function amount(value: unknown): number | undefined {
	if (typeof value === "string" && !/^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return undefined;
	const parsed = asNumber(value);
	// A nonzero decimal that underflows to zero is not a free rate.
	if (parsed === 0 && typeof value === "string" && /[1-9]/.test(value.split(/[eE]/, 1)[0])) return undefined;
	return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function tokenCount(value: unknown): number | undefined {
	const parsed = amount(value);
	return parsed !== undefined && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** USD per token → USD per Mtok, rounded to 6 decimals so comparisons stay stable. */
function perMillion(costUsd: number): number {
	return Math.round(costUsd * 1e6 * 1e6) / 1e6;
}

/** Reject malformed or conflicting rates instead of silently picking a tier. */
function pricingFor(modalities: ModalityEntry[], type: "prompt" | "completion" | "cached_prompt" | "cache_write"): number | undefined {
	let price: number | undefined;
	for (const modality of modalities) {
		if (modality.type !== "text" || !Array.isArray(modality.pricing)) continue;
		for (const entry of modality.pricing) {
			if (!entry || typeof entry !== "object") continue;
			const { type: kind, cost_usd, unit } = entry as { type?: unknown; cost_usd?: unknown; unit?: unknown };
			if (kind !== type) continue;
			const cost = amount(cost_usd);
			if (unit !== "token" || cost === undefined) return undefined;
			const rate = perMillion(cost);
			if (!Number.isFinite(rate) || (cost > 0 && rate === 0) || (price !== undefined && price !== rate)) return undefined;
			price = rate;
		}
	}
	return price;
}

function limitFor(modalities: ModalityEntry[], field: "supported_inputs" | "max_length"): number | undefined {
	let best: number | undefined;
	for (const modality of modalities) {
		const source = modality[field];
		if (!source || typeof source !== "object") continue;
		const raw = field === "supported_inputs"
			? (source as { max_context_length?: unknown }).max_context_length
			: source;
		const value = raw && typeof raw === "object" && (raw as { unit?: unknown }).unit === "token"
			? tokenCount((raw as { value?: unknown }).value) : undefined;
		if (value !== undefined && (best === undefined || value > best)) best = value;
	}
	return best;
}

/** Local reasoning support only: the feed marks it on each output modality. */
function supportsReasoning(modalities: ModalityEntry[]): boolean {
	for (const modality of modalities) {
		const params = modality.supported_parameters;
		if (params && typeof params === "object" && "reasoning" in (params as Record<string, unknown>)) return true;
	}
	return false;
}

/**
 * A normalized row (as written to the cache) keeps its values; a feed row is
 * converted from per-token USD to per-Mtok USD.
 */
function normalizePricingRow(entry: unknown): PricingRow | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const record = entry as Record<string, unknown>;
	if (typeof record.id !== "string" || record.id.trim() === "") return undefined;
	const cachedInput = amount(record.input);
	const cachedOutput = amount(record.output);
	const cacheRead = amount(record.cacheRead);
	const cacheWrite = amount(record.cacheWrite);
	if (cachedInput === undefined || cachedOutput === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined;
	const inputTypes: Modality[] = [];
	if (Array.isArray(record.inputTypes)) {
		for (const type of record.inputTypes) {
			if ((type === "text" || type === "image") && !inputTypes.includes(type)) inputTypes.push(type);
		}
	}
	if (!inputTypes.includes("text")) inputTypes.unshift("text");
	const contextWindow = tokenCount(record.contextWindow);
	const maxTokens = tokenCount(record.maxTokens);
	return {
		id: record.id.trim(),
		input: cachedInput,
		output: cachedOutput,
		cacheRead,
		cacheWrite,
		...(contextWindow === undefined ? {} : { contextWindow }),
		...(maxTokens === undefined ? {} : { maxTokens }),
		inputTypes,
		...(typeof record.reasoning === "boolean" ? { reasoning: record.reasoning } : {}),
	};
}

/**
 * Normalize the public pricing feed into rows. Require prompt, completion,
 * cached-input and cache-write rates; incomplete rows are not safe estimates.
 * Normalized rows are accepted only from the local cache, never from the feed.
 */
export function extractPricing(payload: unknown, cached = false): PricingRow[] {
	const entries = Array.isArray(payload) ? payload
		: payload && typeof payload === "object" && "data" in payload && Array.isArray(payload.data)
			? payload.data : undefined;
	if (!entries) return [];
	const rows: PricingRow[] = [];
	const counts = new Map<string, number>();
	for (const entry of entries) {
		if (entry && typeof entry === "object" && typeof entry.id === "string") {
			const id = entry.id.trim();
			counts.set(id, (counts.get(id) ?? 0) + 1);
		}
	}
	for (const entry of entries) {
		if (cached) {
			const normalized = normalizePricingRow(entry);
			if (normalized) rows.push(normalized);
			continue;
		}
		if (!entry || typeof entry !== "object") continue;
		const record = entry as { id?: unknown; is_ready?: unknown; input_modalities?: unknown; output_modalities?: unknown };
		if (typeof record.id !== "string" || record.id.trim() === "") continue;
		if (record.is_ready === false) continue;
		const inputs = asModalities(record.input_modalities);
		const outputs = asModalities(record.output_modalities);
		const input = pricingFor(inputs, "prompt");
		const output = pricingFor(outputs, "completion");
		const cacheRead = pricingFor(inputs, "cached_prompt");
		const cacheWrite = pricingFor(inputs, "cache_write");
		if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) continue;
		const inputTypes: Modality[] = [];
		for (const modality of inputs) {
			if (modality.type === "text" || modality.type === "image") {
				if (!inputTypes.includes(modality.type)) inputTypes.push(modality.type);
			}
		}
		if (!inputTypes.includes("text")) inputTypes.unshift("text");
		const contextWindow = limitFor(inputs, "supported_inputs");
		const maxTokens = limitFor(outputs, "max_length");
		rows.push({
			id: record.id.trim(),
			input,
			output,
			cacheRead,
			cacheWrite,
			...(contextWindow === undefined ? {} : { contextWindow }),
			...(maxTokens === undefined ? {} : { maxTokens }),
			inputTypes,
			reasoning: supportsReasoning(outputs),
		});
	}
	return rows.filter((row) => counts.get(row.id) === 1).sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

export function indexPricing(rows: PricingRow[]): PricingIndex {
	const index: Record<string, PriceInfo> = Object.create(null);
	for (const { id, ...rest } of rows) {
		if (!Object.hasOwn(index, id)) index[id] = rest;
	}
	return index;
}

/** Catalog entries advertise tool calling only for chat agents, never for apply/compact/transcribe models. */
function isChatCapable(model: CatalogModel): boolean {
	return Array.isArray(model.supported_parameters) && model.supported_parameters.includes("tools");
}

function thinkingLevelMap(rejects: ThinkingLevel[] | undefined): Record<ThinkingLevel, string | null> {
	const map = { ...DEFAULT_EFFORT_MAP };
	for (const level of rejects ?? []) map[level] = null;
	return map;
}

function compat() {
	return {
		// Morph runs a custom inference stack; don't send OpenAI-only fields.
		supportsStore: false,
		supportsDeveloperRole: false,
		// reasoning_effort verified live (per-model rejections handled in thinkingLevelMap)
		supportsReasoningEffort: true,
		// Morph documents max_tokens (not max_completion_tokens)
		maxTokensField: "max_tokens" as const,
		// Morph advertises prompt_cache_key / x-session-id for prefix-cache
		// affinity; pi sends them only when sessionAffinityFormat is "openai".
		sessionAffinityFormat: "openai" as const,
		sendSessionAffinityHeaders: true,
	};
}

function baseModel(id: string, name: string, cost: { input: number; output: number; cacheRead: number; cacheWrite: number }) {
	return {
		id,
		name,
		cost,
		compat: compat(),
	};
}

/**
 * Map one catalog entry to a pi model.
 * `undefined` means "do not list": uncurated ID without the opt-in, or an
 * approval-gated model without the privileged opt-in.
 */
export function toPiModel(
	model: CatalogModel,
	pricing: PricingIndex = {},
	options: IncludeOptions = DEFAULT_INCLUDE,
) {
	const id = model.id;
	const curated = Object.hasOwn(MODEL_META, id) ? MODEL_META[id] : undefined;
	const feed = Object.hasOwn(pricing, id) ? pricing[id] : undefined;

	if (!curated) {
		if (/abliterated/i.test(id) && !options.includePrivileged) return undefined;
		if (!isChatCapable(model) || (!feed && !options.includeUnverified)) return undefined;
		const label = model.name?.trim() || id;
		const reasoning = feed?.reasoning ?? model.supported_parameters?.includes("reasoning") ?? false;
		return {
			...baseModel(id, `${label} (Morph${feed ? "" : ", unverified pricing; cost excluded from totals"})`, {
				input: feed?.input ?? 0, output: feed?.output ?? 0,
				cacheRead: feed?.cacheRead ?? 0, cacheWrite: feed?.cacheWrite ?? 0,
			}),
			reasoning,
			thinkingLevelMap: reasoning ? thinkingLevelMap(undefined) : undefined,
			input: feed?.inputTypes ?? (["text"] as Modality[]),
			contextWindow: feed?.contextWindow ?? DEFAULT_CONTEXT,
			maxTokens: Math.min(feed?.maxTokens ?? MAX_OUTPUT_CAP, MAX_OUTPUT_CAP),
		};
	}

	if (curated.privileged && !options.includePrivileged) return undefined;

	const cost = {
		input: feed?.input ?? curated.pricing.input,
		output: feed?.output ?? curated.pricing.output,
		cacheRead: feed?.cacheRead ?? curated.pricing.cacheRead ?? 0,
		cacheWrite: feed?.cacheWrite ?? curated.pricing.cacheWrite ?? 0,
	};
	const inputTypes = feed?.inputTypes ?? curated.inputTypes ?? (["text"] as Modality[]);
	const reasoning = feed?.reasoning ?? true;
	return {
		...baseModel(id, `${curated.name} (Morph)`, cost),
		reasoning,
		thinkingLevelMap: reasoning ? thinkingLevelMap(curated.rejects) : undefined,
		input: (inputTypes.includes("image") ? ["text", "image"] : ["text"]) as Modality[],
		contextWindow: feed?.contextWindow ?? curated.contextWindow ?? DEFAULT_CONTEXT,
		maxTokens: Math.min(feed?.maxTokens ?? MAX_OUTPUT_CAP, MAX_OUTPUT_CAP),
	};
}

/** Keep actionable diagnostics from repeating across reloads in the same process. */
const announced = new Set<string>();

function warnOnce(message: string): void {
	if (announced.has(message)) return;
	announced.add(message);
	console.warn(message);
}

function register(pi: ExtensionAPI, apiKey: string, snapshot: Snapshot, options: IncludeOptions): void {
	const pricing = indexPricing(snapshot.pricing);
	const seen = new Set<string>();
	const models = [];
	for (const model of snapshot.models) {
		if (seen.has(model.id)) continue;
		const mapped = toPiModel(model, pricing, options);
		if (!mapped) continue;
		seen.add(model.id);
		models.push(mapped);
	}
	if (models.length === 0) {
		pi.unregisterProvider("morph");
		warnOnce("[morph-provider] Catalog has no verified chat models; Morph models will not be listed.");
		return;
	}
	pi.registerProvider("morph", {
		name: "Morph",
		baseUrl: BASE_URL,
		// Same credential that successfully fetched this catalog so discovery
		// and chat stay consistent; auth.json works without a shell env var.
		apiKey,
		api: "openai-completions",
		authHeader: true,
		headers: { "User-Agent": USER_AGENT },
		models,
	});
}

async function fetchModels(apiKey: string): Promise<CatalogModel[]> {
	const response = await fetch(`${BASE_URL}/models`, {
		headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": USER_AGENT },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new CatalogHttpError(response.status);
	}
	const models = parseCatalog(await response.json());
	if (!models) throw new Error("invalid model catalog returned for this key");
	return models;
}

/**
 * Limits and list prices. Public endpoint, so a failure must not fail discovery:
 * last-known cached or curated snapshot estimates take over for that session.
 */
async function fetchPricing(): Promise<PricingRow[]> {
	const response = await fetch(PRICING_URL, {
		headers: { "User-Agent": USER_AGENT },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const rows = extractPricing(await response.json());
	if (!rows.length) throw new Error("no valid list pricing returned");
	return rows;
}

/** Only warn for discovered curated models that would actually be registered. */
function warnCuratedPricingFallback(models: CatalogModel[], pricing: PricingRow[]): void {
	const pricedIds = new Set(pricing.map((row) => row.id));
	const { includePrivileged } = readIncludeOptions();
	if (models.some(({ id }) => Object.hasOwn(MODEL_META, id) && !pricedIds.has(id)
		&& (includePrivileged || !MODEL_META[id].privileged))) {
		warnOnce("[morph-provider] List pricing missing for discovered models; using curated snapshot estimates, which may be stale.");
	}
}

async function fetchSnapshot(apiKey: string, previous?: Snapshot): Promise<Snapshot> {
	const [models, pricing] = await Promise.all([
		fetchModels(apiKey),
		fetchPricing().catch(() => undefined),
	]);
	const cachedPricing = previous?.pricing ?? [];
	if (pricing !== undefined) {
		const pricedIds = new Set(pricing.map((row) => row.id));
		const modelIds = new Set(models.map((model) => model.id));
		const retained = cachedPricing.filter((row) => modelIds.has(row.id) && !pricedIds.has(row.id));
		if (retained.length) {
			warnOnce("[morph-provider] List pricing incomplete for discovered models; retaining last-known cached estimates, which may be stale.");
		}
		const combined = [...pricing, ...retained];
		warnCuratedPricingFallback(models, combined);
		return { models, pricing: combined.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)) };
	}
	if (cachedPricing.some((row) => models.some((model) => model.id === row.id))) {
		warnOnce("[morph-provider] List pricing unavailable; using last-known cached estimates, which may be stale.");
	}
	warnCuratedPricingFallback(models, cachedPricing);
	return { models, pricing: cachedPricing };
}

/** Accepts the current `{ models, pricing }` shape and the legacy bare-catalog array. */
export function parseSnapshot(payload: unknown): Snapshot | undefined {
	const models = parseCatalog(payload);
	if (models) return { models, pricing: [] };
	if (payload && typeof payload === "object" && "models" in payload) {
		const record = payload as { models?: unknown; pricing?: unknown };
		const nested = parseCatalog(record.models);
		if (!nested) return undefined;
		return { models: nested, pricing: extractPricing(record.pricing, true) };
	}
	return undefined;
}

async function loadSnapshot(path: string): Promise<Snapshot | undefined> {
	try {
		return parseSnapshot(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return undefined;
	}
}

function warnAuthFailure(error: unknown): void {
	const reason = error instanceof Error ? error.message : String(error);
	console.warn(`[morph-provider] Authentication failed (${reason}); update the morph entry in auth.json or MORPH_API_KEY. Morph models will not be listed.`);
}

function registerColdFallback(pi: ExtensionAPI, apiKey: string, error: unknown, options: IncludeOptions): void {
	const reason = error instanceof Error ? error.message : String(error);
	if (isCatalogAuthFailure(error)) {
		warnAuthFailure(error);
		return;
	}
	register(pi, apiKey, { models: FALLBACK_META_IDS.map((id) => ({ id, owned_by: "morph" })), pricing: [] }, options);
	warnOnce(
		`[morph-provider] Model fetch failed (${reason}) and no cache is available; registered the curated fallback models. Check MORPH_BASE_URL (${BASE_URL}) and that the key is valid.`,
	);
}

/** Background refresh: swap in a new snapshot only when it actually differs. */
async function refreshInBackground(
	pi: ExtensionAPI,
	apiKey: string,
	path: string,
	previous: Snapshot,
): Promise<void> {
	try {
		const fresh = await fetchSnapshot(apiKey, previous);
		await writePrivateCache(path, fresh);
		if (JSON.stringify(fresh) !== JSON.stringify(previous)) register(pi, apiKey, fresh, readIncludeOptions());
	} catch (error) {
		try {
			// A refresh that finishes after the runtime shut down has nothing left to update.
			if (isDisposedRuntimeError(error)) return;
			if (isCatalogAuthFailure(error)) {
				pi.unregisterProvider("morph");
				warnAuthFailure(error);
				return;
			}
			warnStaleCatalog("morph-provider", error);
		} catch {
			// A reloaded extension's API is inactive; nothing is left to update.
		}
	}
}

export async function morphProvider(pi: ExtensionAPI, agentDir: string): Promise<{ refresh?: Promise<void> }> {
	const path = join(agentDir, ".cache", "morph-models.json");
	const options = readIncludeOptions();
	const apiKey = await readAuthKey(agentDir, "morph", "MORPH_API_KEY");
	if (!apiKey) {
		console.warn(
			"[morph-provider] No API key found — set MORPH_API_KEY or add a `morph` entry to ~/.pi/agent/auth.json. Morph models will not be listed.",
		);
		return {};
	}

	const cached = await loadSnapshot(path);
	if (cached) {
		register(pi, apiKey, cached, options);
		return { refresh: refreshInBackground(pi, apiKey, path, cached) };
	}

	try {
		const fresh = await fetchSnapshot(apiKey);
		await writePrivateCache(path, fresh);
		register(pi, apiKey, fresh, options);
	} catch (error) {
		registerColdFallback(pi, apiKey, error, options);
	}
	return {};
}
