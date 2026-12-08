/**
 * Pi's agent-directory resolution without importing the SDK at runtime
 * (the SDK needs Node 22+ APIs such as fs.globSync; unit tests run on Node 20).
 *
 * Mirrors stock v1.4.0 `getAgentDir()` (packages/coding-agent/src/config.ts):
 * a non-empty PI_CODING_AGENT_DIR wins, with `~`, `~/` (and `~\` on Windows)
 * expanded against the home directory; otherwise `~/.pi/agent`.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.PI_CODING_AGENT_DIR;
	if (!configured) return join(homedir(), ".pi", "agent");
	if (configured === "~") return homedir();
	if (configured.startsWith("~/") || (process.platform === "win32" && configured.startsWith("~\\"))) {
		return join(homedir(), configured.slice(2));
	}
	return configured;
}

/**
 * API key for `provider`: its `auth.json` entry in `agentDir` (a bare string or
 * `{ "key": "..." }`) first, so a shell env var is not required, then `process.env[envName]`.
 */
export async function readAuthKey(agentDir: string, provider: string, envName: string): Promise<string | undefined> {
	try {
		const auth = JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>;
		const entry = auth[provider];
		if (typeof entry === "string") return entry;
		if (entry && typeof entry === "object" && typeof (entry as { key?: unknown }).key === "string") {
			return (entry as { key: string }).key;
		}
	} catch {
		// No readable auth.json entry; fall back to the environment.
	}
	return process.env[envName] || undefined;
}
