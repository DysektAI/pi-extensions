/**
 * gh-body-guard.ts
 *
 * Blocks shell commands that post GitHub text inline (`gh pr comment --body`),
 * which shells mangle. The rules live in the AI Agent Kit's
 * `shared/scripts/gh_body_guard.py`, shared with its Claude and Codex hooks.
 * Without that script, or without Python, every command is allowed.
 *
 * This is a guardrail against mistakes, not a security boundary.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PYTHON_CANDIDATES, resolveKitScript } from "./_shared/kit-repo.ts";
import { guardVerdict } from "./gh-body-guard/runner.ts";

/** Pi shell tool name to the hook tool name, which selects the shell syntax. */
const SHELL_TOOLS: ReadonlyMap<string, string> = new Map([["bash", "Bash"], ["powershell", "PowerShell"]]);

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event) => {
		const toolName = SHELL_TOOLS.get(event.toolName);
		if (!toolName) return;
		const { command } = event.input as { command?: unknown };
		if (typeof command !== "string") return;
		const script = resolveKitScript("gh_body_guard.py");
		if (!script) return;
		const reason = await guardVerdict(script, PYTHON_CANDIDATES, {
			tool_name: toolName, tool_input: { command },
		});
		if (reason) return { block: true, reason };
	});
}
