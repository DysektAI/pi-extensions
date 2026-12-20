import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readAuthKey, readStoredAuthKey } from "./agent-dir.ts";

const ENV = "PI_EXTENSIONS_TEST_AUTH_KEY";

test("readAuthKey prefers the auth.json entry and falls back to the environment", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-auth-key-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	t.after(() => delete process.env[ENV]);
	process.env[ENV] = "from-env";

	assert.equal(await readAuthKey(dir, "demo", ENV), "from-env", "missing auth.json");

	await writeFile(join(dir, "auth.json"), "{not json");
	assert.equal(await readAuthKey(dir, "demo", ENV), "from-env", "malformed auth.json");

	await writeFile(join(dir, "auth.json"), JSON.stringify({ demo: "bare-key", other: { key: "nope" } }));
	assert.equal(await readAuthKey(dir, "demo", ENV), "bare-key");

	await writeFile(join(dir, "auth.json"), JSON.stringify({ demo: { type: "api_key", key: "object-key" } }));
	assert.equal(await readAuthKey(dir, "demo", ENV), "object-key");
	assert.equal(await readStoredAuthKey(dir, "demo"), "object-key");
	assert.equal(await readStoredAuthKey(dir, "missing"), undefined);

	await writeFile(join(dir, "auth.json"), JSON.stringify({ demo: { type: "oauth" } }));
	assert.equal(await readAuthKey(dir, "demo", ENV), "from-env", "entry without a string key");

	process.env[ENV] = "";
	assert.equal(await readAuthKey(dir, "demo", ENV), undefined, "empty env var");
});
