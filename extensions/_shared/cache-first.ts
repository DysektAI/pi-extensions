import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Cache-first catalog registration for network-backed providers.
 *
 * Pi loads extensions serially, so awaiting a `/models` fetch in each provider
 * factory stacks every provider's network latency (up to its timeout) onto
 * startup. With a cached catalog the provider registers immediately and the
 * fresh catalog replaces it in the background; only a cold cache blocks.
 */
export interface CacheFirstCatalog<T> {
	/** `undefined` means no usable cache: the first fetch then blocks. */
	loadCache: () => Promise<T[] | undefined>;
	fetchFresh: () => Promise<T[]>;
	saveCache: (models: T[]) => Promise<void>;
	register: (models: T[]) => void;
	/** Cold-cache fetch failure: the provider's existing fallback path. */
	onColdFailure: (error: unknown) => Promise<void> | void;
	/** Background refresh failure; the cached catalog stays registered unless this removes it. */
	onRefreshFailure?: (error: unknown) => void;
}

/** Wrapped so awaiting the registration never waits for the background refresh. */
export interface CacheFirstResult {
	refresh?: Promise<void>;
}

export const nonEmpty = <T>(models: T[]): T[] | undefined => (models.length > 0 ? models : undefined);

/** Non-auth refresh failure: the cached catalog stays, but say it may be stale. */
/** Pi throws this from a captured pi/ctx once the session runtime is gone (e.g. after `pi -p`). */
export function isDisposedRuntimeError(error: unknown): boolean {
	return /is stale after session replacement or reload/.test(error instanceof Error ? error.message : String(error));
}

export function warnStaleCatalog(tag: string, error: unknown): void {
	const reason = error instanceof Error ? error.message : String(error);
	console.warn(`[${tag}] Catalog refresh failed (${reason}); keeping cached models.`);
}

export async function registerCacheFirst<T>(catalog: CacheFirstCatalog<T>): Promise<CacheFirstResult> {
	const cached = await catalog.loadCache();
	if (cached !== undefined) {
		catalog.register(cached);
		return { refresh: refreshInBackground(catalog, JSON.stringify(cached)) };
	}
	try {
		const fresh = await catalog.fetchFresh();
		await catalog.saveCache(fresh);
		catalog.register(fresh);
	} catch (error) {
		await catalog.onColdFailure(error);
	}
	return {};
}

async function refreshInBackground<T>(catalog: CacheFirstCatalog<T>, previous: string): Promise<void> {
	try {
		const fresh = await catalog.fetchFresh();
		await catalog.saveCache(fresh);
		if (JSON.stringify(fresh) !== previous) catalog.register(fresh);
	} catch (error) {
		try {
			// A refresh that finishes after the runtime shut down has nothing left to update.
			if (!isDisposedRuntimeError(error)) catalog.onRefreshFailure?.(error);
		} catch {
			// A reloaded extension's API is inactive; nothing is left to update.
		}
	}
}

/** Non-OK catalog response; `status` separates rejected keys from transient failures. */
export class CatalogHttpError extends Error {
	readonly status: number;

	constructor(status: number) {
		super(`HTTP ${status}`);
		this.status = status;
	}
}

export const isCatalogAuthFailure = (error: unknown): boolean =>
	error instanceof CatalogHttpError && (error.status === 401 || error.status === 403);

/** Best-effort catalog cache write that keeps the file private (0600) before writing contents. */
export async function writePrivateCache(path: string, value: unknown): Promise<void> {
	try {
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		// Preserve contents until permissions are private; do not use append mode,
		// whose Windows handle lacks the FILE_WRITE_DATA access needed to truncate.
		const file = await open(path, constants.O_WRONLY | constants.O_CREAT, 0o600);
		try {
			// Windows chmod only changes read-only attributes, not ACL privacy,
			// and libuv fchmod can fail reopening an already writable handle.
			// Windows relies on the per-user agent directory ACL; POSIX must chmod
			// successfully before any sensitive catalog contents are written.
			if (process.platform !== "win32") await file.chmod(0o600);
			await file.truncate(0);
			await file.writeFile(JSON.stringify(value), "utf8");
		} finally {
			await file.close();
		}
	} catch {
		/* cache is best-effort */
	}
}
