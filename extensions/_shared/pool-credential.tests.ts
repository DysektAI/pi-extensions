import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { poolCommand, readPoolKey, resolvePoolCredential } from "./pool-credential.ts";

async function withEnv(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pool-credential-test-"));
	const env = { HOME: process.env.HOME, TEST_POOL_API_KEY: process.env.TEST_POOL_API_KEY };
	delete process.env.TEST_POOL_API_KEY;
	try {
		await run(dir);
	} finally {
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(dir, { recursive: true, force: true });
	}
}

test("resolvePoolCredential prefers stored auth, then the pool wrapper, then the environment", async () => {
	await withEnv(async (dir) => {
		const poolDir = join(dir, "example-pool");
		const script = join(poolDir, "example-pool");
		await mkdir(poolDir, { recursive: true });
		await writeFile(script, "#!/usr/bin/env bash\nprintf '%s\\n' 'pool-key'\n");

		process.env.TEST_POOL_API_KEY = "env-key";
		const fromEnv = await resolvePoolCredential(dir, "example", "TEST_POOL_API_KEY");
		assert.equal(fromEnv?.apiKey, poolCommand(script));
		assert.equal(fromEnv?.catalogKey(), "pool-key");
		assert.match(fromEnv!.apiKey, /^!(?:bash|"[A-Za-z]:\/[^"\n]+\/Git\/bin\/bash\.exe") "/);

		await writeFile(join(dir, "auth.json"), JSON.stringify({ example: { type: "api_key", key: "stored-key" } }));
		const fromAuth = await resolvePoolCredential(dir, "example", "TEST_POOL_API_KEY");
		assert.equal(fromAuth?.apiKey, "stored-key");
		assert.equal(fromAuth?.catalogKey(), "stored-key");

		await rm(join(dir, "auth.json"));
		await rm(poolDir, { recursive: true, force: true });
		const envOnly = await resolvePoolCredential(dir, "example", "TEST_POOL_API_KEY");
		assert.equal(envOnly?.apiKey, "env-key");
		assert.equal(envOnly?.catalogKey(), "env-key");

		delete process.env.TEST_POOL_API_KEY;
		assert.equal(await resolvePoolCredential(dir, "example", "TEST_POOL_API_KEY"), undefined);
	});
});

test("readPoolKey returns undefined when the wrapper fails or prints nothing", async () => {
	await withEnv(async (dir) => {
		const failing = join(dir, "failing.sh");
		const empty = join(dir, "empty.sh");
		await writeFile(failing, "#!/usr/bin/env bash\nexit 1\n");
		await writeFile(empty, "#!/usr/bin/env bash\nexit 0\n");
		assert.equal(readPoolKey(failing), undefined);
		assert.equal(readPoolKey(empty), undefined);
		assert.equal(readPoolKey(join(dir, "missing.sh")), undefined);
	});
});
