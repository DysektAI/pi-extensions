/**
 * Locates scripts in the separately installed AI Agent Kit checkout.
 *
 * Repo discovery, in order:
 *   1. $AI_AGENT_KIT_REPO
 *   2. the `repo` field of the newest install-history.jsonl entry (the state
 *      dir every kit sync appends to)
 *   3. ~/ai-agent-kit
 */

import { closeSync, openSync, readFileSync } from "node:fs";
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

/** Opens the file, because Python exits 2 (the guard's "block") on a script it cannot read. */
function isReadable(path: string): boolean {
	try {
		closeSync(openSync(path, "r"));
		return true;
	} catch {
		return false;
	}
}

/** Path of `<repo>/shared/scripts/<name>` in the first checkout where it is readable. */
export function resolveKitScript(name: string): string | undefined {
	// Lazy, so the history file is only read when the override does not resolve.
	const candidates = [
		() => process.env.AI_AGENT_KIT_REPO,
		repoFromInstallHistory,
		() => join(homedir(), "ai-agent-kit"),
	];
	for (const candidate of candidates) {
		const repo = candidate();
		if (!repo) continue;
		const script = join(repo, "shared", "scripts", name);
		if (isReadable(script)) return script;
	}
	return undefined;
}

/** Interpreters to try in order; the py launcher skips the Windows Store `python` stub. */
export const PYTHON_CANDIDATES: ReadonlyArray<readonly [string, ...string[]]> =
	process.platform === "win32" ? [["py", "-3"], ["python"]] : [["python3"], ["python"]];
