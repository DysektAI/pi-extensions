/**
 * Pure logic for pool-guard (no pi imports, unit-testable).
 *
 * pool-guard gives the ai-agent-kit key-pool engine (`<agentDir>/bin/pool.py`)
 * feedback from real requests. Providers are discovered from models.json entries
 * whose apiKey is a pool wrapper command such as
 * `!bash $HOME/.pi/agent/deepseek-pool/ds-pool`. The engine owns all key files;
 * this extension only asks it to bench or promote the pool's current key.
 */
import { join } from "node:path";

export type Outcome = "ok" | "exhausted" | "dead";

/** Error text meaning the key's quota/subscription is used up or rate limited. */
export const QUOTA_PATTERNS: readonly RegExp[] = [
	/\b1310\b/, // Z.AI weekly/monthly limit exhausted
	/limit exhausted/i,
	/insufficient_quota/i,
	/insufficient (balance|credits)/i,
	/rate[ _-]?limit/i,
	/RESOURCE_EXHAUSTED/i,
	/resource has been exhausted/i,
	/quota exceeded/i,
	/exceeded your current quota/i,
	/out of budget/i,
	/usage limit reached/i,
	/\b(Free|Go)UsageLimitError\b/,
];

// MiniMax-specific status codes and localized plan or balance messages.
const MINIMAX_CN_QUOTA = [
	/\b2056\b/, // Legacy responses can provide the drained-window code without a label.
	/"(?:status_code|code)"\s*:\s*(?:"(?:1008|2067)"|(?:1008|2067)(?=\s*[,}]))/,
	/\b(?:status[_ ]code|code)\s*[:=]?\s*(?:1008|2067)\b/i,
	/\u7528\u91cf\u4e0a\u9650|\u989d\u5ea6\u4e0d\u8db3|\u4f59\u989d\u4e0d\u8db3|\u79ef\u5206\u4e0d\u8db3/,
];

/** Error text meaning the key itself was rejected. */
export const AUTH_PATTERNS: readonly RegExp[] = [
	/invalid api key/i,
	/invalid_api_key/i,
	/invalid credential/i,
	/api[ _]?key (is )?not valid/i,
	/API_KEY_INVALID/,
	/unauthorized/i,
	/authentication (failed|error)/i,
	/incorrect api key/i,
];

const POOL_COMMAND = /^!bash\s+(?:"([^"]+)"|(\S+))/;

/** Map provider id -> pool name (`<name>-pool`) for kit pool-engine wrappers. */
export function discoverPools(models: unknown, agentDir: string, exists: (path: string) => boolean): Map<string, string> {
	const pools = new Map<string, string>();
	if (!exists(join(agentDir, "bin", "pool.py"))) return pools;
	const providers = (models as { providers?: Record<string, { apiKey?: unknown }> } | undefined)?.providers ?? {};
	for (const [id, config] of Object.entries(providers)) {
		const command = typeof config?.apiKey === "string" ? config.apiKey.match(POOL_COMMAND) : null;
		const script = (command?.[1] ?? command?.[2])?.replace(/\\/g, "/");
		const dir = script?.match(/\/([a-z0-9-]+)-pool\/[^/]+$/i)?.[1];
		if (dir && exists(join(agentDir, `${dir}-pool`))) pools.set(id, dir);
	}
	return pools;
}

/** Map an HTTP status to a bench outcome, if it means anything for the key. */
export function outcomeForStatus(status: number): { outcome: Outcome; reason: string } | undefined {
	if (status === 402 || status === 429) return { outcome: "exhausted", reason: `http ${status}` };
	// Gateways also answer 401/403 for upstream trouble: bench for re-probe, not dead.
	if (status === 401 || status === 403) return { outcome: "exhausted", reason: `http ${status} auth` };
	if (status >= 200 && status < 300) return { outcome: "ok", reason: "" };
	return undefined;
}

/** Classify assistant error text that arrived without a decisive HTTP status. */
export function reasonForError(text: string, pool?: string): string | undefined {
	if (pool === "minimax-cn" && MINIMAX_CN_QUOTA.some((pattern) => pattern.test(text))) return "quota error";
	if (QUOTA_PATTERNS.some((re) => re.test(text))) return "quota error";
	if (AUTH_PATTERNS.some((re) => re.test(text))) return "auth error";
	return undefined;
}

function openRouterFailure(text: string, status?: number): { reason?: string; preserveKey?: boolean } {
	// Pi surfaces either a bare JSON error or an HTTP status followed by that JSON.
	const jsonStart = text.indexOf("{");
	let detail: { code?: unknown; message?: unknown; metadata?: { limit_source?: unknown; scope?: unknown } } | undefined;
	if (jsonStart !== -1) {
		try {
			const body = JSON.parse(text.slice(jsonStart));
			detail = body.error ?? body;
		} catch {
			// Some transport errors only have a status or plain text.
		}
	}
	const code = typeof detail?.code === "number" ? detail.code : status ?? Number(/\b(401|402|403|429)\b/.exec(
		jsonStart === -1 ? text : text.slice(0, jsonStart),
	)?.[1]);
	const source = detail?.metadata?.limit_source;
	const keyBudget = source === "openrouter_key_limit" ||
		(source === "openrouter_guardrail_budget" && detail?.metadata?.scope === "api_key");
	const message = typeof detail?.message === "string" ? detail.message : text;
	if (
		(typeof source === "string" && source.startsWith("upstream_")) ||
		source === "openrouter_free_tier_per_minute" ||
		source === "openrouter_in_flight_budget" ||
		(code === 429 && /rate.limited upstream|^provider returned error$/i.test(message)) ||
		(code === 403 && !keyBudget)
	) return { preserveKey: true };
	if (code === 403) return { reason: "http 403 key budget" };
	const result = outcomeForStatus(code);
	return { reason: result?.outcome === "exhausted" ? result.reason : reasonForError(message) };
}

const MAX_RETRY_SECONDS = 30 * 24 * 3600;

/**
 * Upstream retry window in seconds, from response headers or provider error text.
 *
 * Headers win: `retry-after-ms`, then `retry-after` as seconds or an HTTP date. Pi
 * refuses to sleep past its own cap and reports the value it declined to wait for
 * ("Server requested 21437s retry delay (max: 60s)"), which is the fallback for a
 * provider whose reply reaches us only as error text. Non-positive, non-finite,
 * or over-thirty-day delays leave the engine in charge of its default cooldown.
 */
export function retryAfterSeconds(headers: Record<string, string> | undefined, errorText?: string): number | undefined {
	const seconds = parseRetryAfter(headers, errorText);
	return seconds !== undefined && Number.isFinite(seconds) && seconds > 0 && seconds <= MAX_RETRY_SECONDS
		? seconds : undefined;
}

/** Read the preferred retry signal before applying the safety ceiling. */
function parseRetryAfter(headers: Record<string, string> | undefined, errorText?: string): number | undefined {
	const lower = new Map<string, string>();
	for (const [name, value] of Object.entries(headers ?? {})) lower.set(name.toLowerCase(), value);
	const millis = Number.parseFloat(lower.get("retry-after-ms") ?? "");
	if (Number.isFinite(millis) && millis > 0) return millis / 1000;
	const raw = lower.get("retry-after");
	if (raw) {
		const seconds = Number.parseFloat(raw);
		if (Number.isFinite(seconds) && seconds > 0) return seconds;
		const date = Date.parse(raw);
		if (!Number.isNaN(date)) {
			const until = (date - Date.now()) / 1000;
			if (until > 0) return until;
		}
	}
	const declined = /server requested (\d+)s retry delay/i.exec(errorText ?? "");
	return declined ? Number(declined[1]) : undefined;
}

/** Pool state as reported by `pool.py <pool> --status`. */
export interface PoolSnapshot {
	/** Whether the engine would hand out a key right now. */
	usable: boolean;
	/** Epoch ms after which a benched key becomes retryable, when known. */
	nextRetryAt?: number;
}

/** Parse `--status` JSON. Unknown fields, older engines, and junk yield undefined. */
export function parsePoolStatus(raw: string): PoolSnapshot | undefined {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!data || typeof data !== "object") return undefined;
	const status = data as { usable?: unknown; counts?: { active?: unknown }; next_retry_at?: unknown };
	const retryAt = typeof status.next_retry_at === "number" ? status.next_retry_at * 1000 : undefined;
	if (typeof status.usable === "boolean") return { usable: status.usable, nextRetryAt: retryAt };
	// Engines before --until report counts only; an active key is still decisive.
	const active = typeof status.counts?.active === "number" ? status.counts.active : undefined;
	// Zero active keys may still leave a cooled exhausted key usable for trial.
	return active !== undefined && active > 0 ? { usable: true, nextRetryAt: retryAt } : undefined;
}

export interface FallbackCandidate {
	provider: string;
	id: string;
}

/**
 * First candidate that is not the current provider and whose pool, when the
 * provider is pooled, has a usable key. Candidate order is the caller's
 * preference; an unpooled provider needs no pool check.
 */
export function pickFallback(
	currentProvider: string | undefined,
	candidates: readonly FallbackCandidate[],
	pools: Map<string, string>,
	status: (pool: string) => PoolSnapshot | undefined,
	cache = new Map<string, PoolSnapshot | undefined>(),
): FallbackCandidate | undefined {
	for (const candidate of candidates) {
		if (candidate.provider === currentProvider) continue;
		const pool = pools.get(candidate.provider);
		if (pool) {
			if (!cache.has(pool)) cache.set(pool, status(pool));
			if (!cache.get(pool)?.usable) continue;
		}
		return candidate;
	}
	return undefined;
}

export interface PoolCurrent {
	/** Fingerprint of the pool's current key (`state.json` "current"). */
	fingerprint?: string;
	/** Whether that key is under trial from exhausted.txt. */
	trial: boolean;
}

export interface GuardDeps {
	/** Run `pool.py <pool> --report <outcome> [--reason] [--key key#<fp>] [--until <s>]`. */
	report(pool: string, outcome: Outcome, reason: string, fingerprint?: string, untilSec?: number): void;
	/** Read the pool's current key fingerprint (never key text). */
	current(pool: string): PoolCurrent;
	now(): number;
}

/** Window for deduplicating feedback about the same key. */
export const DEDUPE_MS = 3000;

/** Attribute request feedback to pool keys and deduplicate benches, allowing retry-window enrichment. */
export function createGuard(pools: Map<string, string>, deps: GuardDeps) {
	const lastBench = new Map<string, { fingerprint?: string; at: number; untilSec?: number }>();
	// Key in use when the latest request to each pool started, so a late report
	// cannot bench a different key that was picked in the meantime.
	const inFlight = new Map<string, PoolCurrent & { status?: number; headers?: Record<string, string> }>();
	const bench = (pool: string, reason: string, untilSec?: number, fingerprint = inFlight.get(pool)?.fingerprint) => {
		const at = deps.now();
		const previous = lastBench.get(pool);
		const recent = previous !== undefined && previous.fingerprint === fingerprint && at - previous.at < DEDUPE_MS;
		if (recent && !(untilSec !== undefined && previous.untilSec === undefined)) return;
		lastBench.set(pool, { fingerprint, at, untilSec });
		deps.report(pool, "exhausted", reason, fingerprint, untilSec);
	};
	return {
		onRequest(provider: string | undefined): void {
			const pool = provider ? pools.get(provider) : undefined;
			if (pool) inFlight.set(pool, deps.current(pool));
		},
		onResponse(provider: string | undefined, status: number, headers?: Record<string, string>): void {
			const pool = provider ? pools.get(provider) : undefined;
			if (!pool) return;
			if (pool === "openrouter") {
				const request = inFlight.get(pool);
				if (request) Object.assign(request, { status, headers });
				return;
			}
			const result = outcomeForStatus(status);
			if (!result) return;
			if (result.outcome === "ok") {
				const used = inFlight.get(pool) ?? deps.current(pool);
				if (used.trial) deps.report(pool, "ok", "", used.fingerprint);
				return;
			}
			bench(pool, result.reason, retryAfterSeconds(headers));
		},
		/** Return whether the caller should check for an unusable pool. */
		onAssistantError(provider: string | undefined, errorText: string, selectedProvider = provider): boolean {
			const pool = provider ? pools.get(provider) : undefined;
			if (!pool || !errorText) return true;
			if (pool === "openrouter") {
				const request = inFlight.get(pool);
				const { reason, preserveKey } = openRouterFailure(errorText, request?.status);
				if (reason) {
					// A virtual route may expose the physical provider only on the assistant message.
					const fingerprint = request?.fingerprint ??
						(selectedProvider !== provider ? deps.current(pool).fingerprint : undefined);
					if (fingerprint) bench(pool, reason, retryAfterSeconds(request?.headers, errorText), fingerprint);
				}
				inFlight.delete(pool);
				return !preserveKey;
			}
			const reason = reasonForError(errorText, pool);
			if (reason) bench(pool, reason, retryAfterSeconds(undefined, errorText));
			return true;
		},
		onAssistantSuccess(provider: string | undefined, model: string | undefined): void {
			if (!provider || pools.get(provider) !== "openrouter") return;
			const used = inFlight.get("openrouter");
			inFlight.delete("openrouter");
			// The active OpenRouter list requires paid credits. A free response does not verify them.
			if (used?.trial && used.fingerprint && model && model !== "openrouter/free" && !model.endsWith(":free")) {
				deps.report("openrouter", "ok", "", used.fingerprint);
				lastBench.delete("openrouter");
			}
		},
	};
}
