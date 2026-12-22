import { spawn } from "node:child_process";

/** Exit code and stderr, or undefined when the process never ran or did not finish in time. */
function run(
	command: readonly [string, ...string[]], args: string[], input: string, timeoutMs: number,
): Promise<{ code: number; stderr: string } | undefined> {
	return new Promise((resolve) => {
		const [file, ...prefix] = command;
		const child = spawn(file, [...prefix, ...args], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
		let stderr = "";
		const settle = (code: number | null) => {
			clearTimeout(timer);
			resolve(code === null ? undefined : { code, stderr });
		};
		// Not spawn's `timeout`: on Windows, killing the py launcher leaves the real
		// interpreter holding stderr, so "close" would wait for it.
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			child.stderr.destroy();
			settle(child.exitCode);
		}, timeoutMs);
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => { stderr += chunk; });
		child.on("error", () => settle(null));
		child.on("close", settle);
		// An interpreter that exits without reading stdin must not crash Pi with EPIPE.
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

/**
 * Runs the kit's hook script and returns its rejection message, or undefined to allow.
 * The script answers 0 (allow) or 2 (block); anything else means this interpreter
 * did not run it, so the next one is tried and the command is allowed at the end.
 */
export async function guardVerdict(
	script: string,
	candidates: ReadonlyArray<readonly [string, ...string[]]>,
	payload: { tool_name: string; tool_input: { command: string } },
	timeoutMs = 10_000,
): Promise<string | undefined> {
	const input = JSON.stringify(payload);
	for (const command of candidates) {
		const result = await run(command, [script], input, timeoutMs);
		if (result?.code === 0) return undefined;
		if (result?.code === 2) return result.stderr.trim() || "Blocked by the AI Agent Kit GitHub body guard.";
	}
	return undefined;
}
