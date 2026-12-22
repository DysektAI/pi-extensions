/**
 * Shared credential resolution for providers backed by Pi key pools.
 *
 * Resolution order mirrors Pi's own credential precedence:
 * 1. `<provider>` entry in the agent dir's auth.json (bare string or `{ key }`)
 * 2. Installed `<provider>-pool/<provider>-pool` wrapper when present
 * 3. `<envName>` environment variable
 *
 * A pool wrapper registers as Pi's `!bash` apiKey command so every request
 * re-runs the pick script. Catalog requests need one concrete key up front,
 * so `catalogKey()` invokes the wrapper directly for the current selection.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readStoredAuthKey } from "./agent-dir.ts";

export interface PoolCredential {
	/** Registered provider apiKey: a `!bash` pool command or the literal auth/env key. */
	apiKey: string;
	/** Concrete key for catalog requests; pool credentials re-run the pick script. */
	catalogKey: () => string | undefined;
}

// Desktop hosts can resolve System32's WSL launcher before Git Bash.
const gitBash = join(process.env.ProgramFiles ?? "C:/Program Files", "Git", "bin", "bash.exe");
const poolShell = process.platform === "win32" && existsSync(gitBash) ? gitBash.replace(/\\/g, "/") : "bash";

/** Use the same interpreter for catalog requests and Pi inference. */
export function poolCommand(scriptPath: string): string {
	return `!${poolShell === "bash" ? "bash" : `"${poolShell}"`} "${scriptPath.replace(/\\/g, "/")}"`;
}

/** Run the provider's pick wrapper once and return its trimmed stdout, if any. */
export function readPoolKey(scriptPath: string): string | undefined {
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
export async function resolvePoolCredential(
	agentDir: string,
	provider: string,
	envName: string,
): Promise<PoolCredential | undefined> {
	const stored = await readStoredAuthKey(agentDir, provider);
	if (stored) return { apiKey: stored, catalogKey: () => stored };
	const scriptPath = join(agentDir, `${provider}-pool`, `${provider}-pool`);
	if (existsSync(scriptPath)) {
		return { apiKey: poolCommand(scriptPath), catalogKey: () => readPoolKey(scriptPath) };
	}
	const envKey = process.env[envName] || undefined;
	return envKey ? { apiKey: envKey, catalogKey: () => envKey } : undefined;
}
