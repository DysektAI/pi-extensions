/**
 * Locates scripts in the separately installed AI Agent Kit checkout.
 *
 * Repo discovery, in order:
 *   1. $AI_AGENT_KIT_REPO
 *   2. the `repo` field of the newest install-history.jsonl entry (the state
 *      dir every kit sync appends to)
 *   3. ~/ai-agent-kit
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function kitStateDir(): string {
	const override = process.env.AI_AGENT_KIT_STATE_DIR;
	if (override) return override;
	if (process.platform === "win32") {
		return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ai-agent-kit");
	}
	return join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "ai-agent-kit");
}

/** Newest recorded `repo` from install-history.jsonl, if any. */
function repoFromInstallHistory(): string | undefined {
	try {
		const text = readFileSync(join(kitStateDir(), "install-history.jsonl"), "utf8");
		for (const line of text.trim().split("\n").reverse()) {
			try {
				const record = JSON.parse(line) as { repo?: unknown };
				if (typeof record.repo === "string" && record.repo) return record.repo;
			} catch {
				// skip malformed lines
			}
		}
	} catch {
		// no history yet
	}
	return undefined;
}

/** Path of `<repo>/shared/scripts/<name>` in the first checkout that has it. */
export function resolveKitScript(name: string): string | undefined {
	const candidates = [
		process.env.AI_AGENT_KIT_REPO,
		repoFromInstallHistory(),
		join(homedir(), "ai-agent-kit"),
	].filter((p): p is string => Boolean(p));
	for (const repo of candidates) {
		const script = join(repo, "shared", "scripts", name);
		if (existsSync(script)) return script;
	}
	return undefined;
}

/** Interpreters to try in order; the py launcher skips the Windows Store `python` stub. */
export const PYTHON_CANDIDATES: ReadonlyArray<readonly [string, ...string[]]> =
	process.platform === "win32" ? [["py", "-3"], ["python"]] : [["python3"], ["python"]];
