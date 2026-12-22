import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import extension from "../gh-body-guard.ts";
import { PYTHON_CANDIDATES } from "../_shared/kit-repo.ts";
import { guardVerdict } from "./runner.ts";

const root = mkdtempSync(join(tmpdir(), "gh body guard "));
const kit = join(root, "kit");
const script = join(kit, "shared", "scripts", "gh_body_guard.py");
mkdirSync(join(kit, "shared", "scripts"), { recursive: true });
// Stands in for the kit script: same stdin and exit-code contract.
writeFileSync(script, [
	"import json, sys",
	"event = json.load(sys.stdin)",
	"if 'BLOCK' in event['tool_input']['command']:",
	"    print('rejected for ' + event['tool_name'], file=sys.stderr)",
	"    sys.exit(2)",
].join("\n"));

const isolated = ["AI_AGENT_KIT_REPO", "AI_AGENT_KIT_STATE_DIR", "HOME", "USERPROFILE"] as const;
const saved = isolated.map((name) => [name, process.env[name]] as const);
after(() => {
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

type Handler = (event: { toolName: string; input: unknown }) => Promise<unknown>;
function loadHandler(repo: string | undefined): Handler {
	for (const name of isolated) process.env[name] = root;
	if (repo) process.env.AI_AGENT_KIT_REPO = repo;
	let handler: Handler | undefined;
	extension({ on: (name: string, value: Handler) => { if (name === "tool_call") handler = value; } } as never);
	assert.ok(handler, "extension did not register tool_call");
	return handler;
}

test("bash and powershell commands the script rejects are blocked with its message", async () => {
	const handler = loadHandler(kit);
	for (const [toolName, hookName] of [["bash", "Bash"], ["powershell", "PowerShell"]]) {
		assert.deepEqual(await handler({ toolName, input: { command: "BLOCK" } }), {
			block: true, reason: `rejected for ${hookName}`,
		});
	}
});

test("allowed commands, other tools and a missing kit script pass", async () => {
	const handler = loadHandler(kit);
	assert.equal(await handler({ toolName: "bash", input: { command: "git status" } }), undefined);
	assert.equal(await handler({ toolName: "write", input: { command: "BLOCK" } }), undefined);
	assert.equal(await handler({ toolName: "bash", input: {} }), undefined);
	const absent = loadHandler(undefined);
	assert.equal(await absent({ toolName: "bash", input: { command: "BLOCK" } }), undefined);
});

const payload = { tool_name: "Bash", tool_input: { command: "BLOCK" } };

test("a missing interpreter or a failing launcher falls back to the next one", async () => {
	const failing = [process.execPath, "-e", "process.exit(103)", "--"] as const;
	const candidates = [["no-such-python-for-test"], failing, ...PYTHON_CANDIDATES] as const;
	assert.equal(await guardVerdict(script, candidates, payload), "rejected for Bash");
});

test("no usable interpreter and a hung interpreter allow the command", async () => {
	assert.equal(await guardVerdict(script, [["no-such-python-for-test"]], payload), undefined);
	const hung = [process.execPath, "-e", "setInterval(() => {}, 1000)", "--"] as const;
	assert.equal(await guardVerdict(script, [hung], payload, 200), undefined);
});
