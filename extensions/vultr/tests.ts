import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	extractModels,
	poolCommand,
	isChatModel,
	parseSnapshot,
	thinkingLevelMap,
	toPiModel,
	toPiModels,
	vultrProvider,
} from "./provider.ts";

const FULL_EFFORTS = ["ultra", "max", "xhigh", "high", "medium", "low", "minimal"];

function inputModality(options: { prompt?: string; cached?: string; cacheWrite?: string; context?: number; unit?: string } = {}) {
	const pricing: unknown[] = [];
	if (options.prompt !== undefined) pricing.push({ type: "prompt", unit: "token", cost_usd: options.prompt });
	if (options.cached !== undefined) pricing.push({ type: "cached_prompt", unit: "token", cost_usd: options.cached });
	if (options.cacheWrite !== undefined) pricing.push({ type: "cache_write", unit: "token", cost_usd: options.cacheWrite });
	return {
		type: "text",
		supported_inputs: options.context === undefined ? {} : { max_context_length: { value: options.context, unit: options.unit ?? "token" } },
		...(pricing.length > 0 ? { pricing } : {}),
	};
}

function imageModality() {
	return { type: "image", supported_inputs: { sources: { type: "enum", values: ["url", "base64"] } } };
}

function outputModality(options: {
	completion?: string;
	maxOut?: number;
	tools?: boolean;
	reasoning?: boolean;
	efforts?: string[];
} = {}) {
	const supported_parameters: Record<string, unknown> = {};
	if (options.tools ?? true) supported_parameters.tools = { type: "boolean" };
	if (options.reasoning ?? true) {
		supported_parameters.reasoning = { type: "object" };
		supported_parameters.reasoning_effort = { type: "enum", values: options.efforts ?? FULL_EFFORTS };
	}
	return {
		type: "text",
		streaming: true,
		...(options.maxOut === undefined ? {} : { max_length: { value: options.maxOut, unit: "token" } }),
		supported_parameters,
		...(options.completion === undefined
			? {}
			: { pricing: [{ type: "completion", unit: "token", cost_usd: options.completion }] }),
	};
}

function chatModel(
	id: string,
	name: string,
	input = inputModality({ prompt: "0.00000015", cached: "0.00000006", context: 1_048_576 }),
	output = outputModality({ completion: "0.0000006", maxOut: 1_048_576 }),
	extra: Record<string, unknown> = {},
) {
	return { schema_version: "2.4", id, name, created: 1797289230, description: "test chat model", input_modalities: [input, imageModality()], output_modalities: [output], ...extra };
}

const deepseekPaid = chatModel("deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214");
const deepseekFree = chatModel(
	"deepseek-v4.1-flash-1214:free",
	"DeepSeek V4.1 Flash 1214 (free)",
	inputModality({ context: 1_048_576 }),
	outputModality({ maxOut: 1_048_576 }),
);
const glmFlash = chatModel(
	"glm-5.3-flash",
	"GLM 5.3 Flash",
	inputModality({ prompt: "0.0000001", cached: "0.00000007", context: 1_048_576 }),
	outputModality({ completion: "0.00000035", maxOut: 1_048_576 }),
);
const plainChat = chatModel(
	"plain-chat",
	"Plain Chat",
	inputModality({ prompt: "0.000001", context: 131_072 }),
	outputModality({ completion: "0.000002", maxOut: 32_768, tools: true, reasoning: false }),
);
const limitedEffort = chatModel(
	"limited-effort",
	"Limited Effort",
	inputModality({ prompt: "0.000001", context: 65_536 }),
	outputModality({ completion: "0.000002", maxOut: 8_192, efforts: ["low", "high"] }),
);
const contentSafety = chatModel(
	"content-safety",
	"Content Safety",
	inputModality({ prompt: "0.00000005", cached: "0.00000003", context: 131_072 }),
	outputModality({ completion: "0.00000015", maxOut: 131_072, tools: false, efforts: ["max", "xhigh", "high", "medium", "low", "minimal"] }),
);
const imageOnly = {
	schema_version: "2.4",
	id: "image-gen",
	name: "Image Gen",
	input_modalities: [inputModality(), imageModality()],
	output_modalities: [{ type: "image", pricing: [{ type: "image", cost_usd: "0.01" }] }],
};
const audioOnly = {
	schema_version: "2.4",
	id: "tts-voice",
	name: "TTS Voice",
	input_modalities: [inputModality()],
	output_modalities: [{ type: "audio", streaming: true }],
};

const feed = { data: [deepseekPaid, deepseekFree, glmFlash, plainChat, limitedEffort, contentSafety, imageOnly, audioOnly] };
const expectedIds = [
	"deepseek-v4.1-flash-1214",
	"deepseek-v4.1-flash-1214:free",
	"glm-5.3-flash",
	"plain-chat",
	"limited-effort",
	"content-safety",
];

test("catalog validation accepts live envelopes and rejects malformed entries", () => {
	assert.equal(extractModels(feed).length, 8);
	assert.equal(extractModels(feed.data).length, 8);
	for (const entries of [[null], [{ id: "" }], [{ id: "  " }], [{ id: 3 }], [{ id: "ok", name: {} }], [{ id: "ok", input_modalities: "bad" }], [{ id: "ok", output_modalities: [null] }]]) {
		assert.deepEqual(extractModels(entries), []);
		assert.deepEqual(extractModels({ data: entries }), []);
	}
	assert.deepEqual(extractModels({ data: "bad" }), []);
	assert.deepEqual(extractModels("nope"), []);
});

test("chat models map live pricing, limits, modalities and reasoning", () => {
	const model = toPiModel(deepseekPaid);
	assert.ok(model);
	assert.equal(model.id, "deepseek-v4.1-flash-1214");
	assert.equal(model.name, "DeepSeek V4.1 Flash 1214");
	assert.equal(model.reasoning, true);
	assert.deepEqual(model.input, ["text", "image"]);
	assert.equal(model.contextWindow, 1_048_576);
	assert.equal(model.maxTokens, 1_048_576);
	assert.deepEqual(model.cost, { input: 0.15, output: 0.6, cacheRead: 0.06, cacheWrite: 0 });
	assert.deepEqual(model.thinkingLevelMap, {
		off: "none",
		minimal: "minimal",
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: "max",
	});
	assert.deepEqual(model.compat, { supportsReasoningEffort: true, maxTokensField: "max_tokens" });

	const free = toPiModel(deepseekFree);
	assert.ok(free);
	assert.equal(free.name, "DeepSeek V4.1 Flash 1214 (free)");
	assert.deepEqual(free.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.equal(free.contextWindow, 1_048_576);
	assert.equal(free.maxTokens, 1_048_576);
});

test("non-chat modalities are filtered out", () => {
	assert.equal(isChatModel(imageOnly as never), false);
	assert.equal(isChatModel(audioOnly as never), false);
	assert.equal(toPiModel(imageOnly as never), undefined);
	assert.equal(toPiModel(audioOnly as never), undefined);
	assert.deepEqual(toPiModels(extractModels(feed)).map((model) => model.id), expectedIds);
});

test("thinking levels hide unsupported efforts and non-reasoning models", () => {
	const limited = toPiModel(limitedEffort);
	assert.ok(limited);
	assert.deepEqual(limited.thinkingLevelMap, {
		off: "none",
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: null,
		max: null,
	});
	const plain = toPiModel(plainChat);
	assert.ok(plain);
	assert.equal(plain.reasoning, false);
	assert.equal(plain.thinkingLevelMap, undefined);
	assert.equal(plain.compat.supportsReasoningEffort, false);
	const safety = toPiModel(contentSafety);
	assert.ok(safety);
	assert.equal(safety.reasoning, true);
	assert.equal(safety.thinkingLevelMap?.off, "none");
	assert.equal(safety.thinkingLevelMap?.max, "max");
	assert.deepEqual(thinkingLevelMap(["ultra"]), {
		off: "none",
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: null,
		max: "ultra",
	});
	assert.equal(thinkingLevelMap(undefined).minimal, "minimal");
});

test("missing pricing and limits fall back conservatively", () => {
	const sparse = {
		id: "sparse-chat",
		name: "Sparse Chat",
		input_modalities: [{ type: "text", pricing: [{ type: "prompt", cost_usd: "0.0000001234" }, { type: "cache_write", cost_usd: "0.00000005" }] }],
		output_modalities: [{ type: "text", supported_parameters: { tools: { type: "boolean" } } }],
	};
	const model = toPiModel(sparse as never);
	assert.ok(model);
	assert.equal(model.name, "Sparse Chat");
	assert.equal(model.cost.input, 0.1234);
	assert.equal(model.cost.output, 0);
	assert.equal(model.cost.cacheRead, 0);
	assert.equal(model.cost.cacheWrite, 0.05);
	assert.equal(model.contextWindow, 131_072);
	assert.equal(model.maxTokens, 131_072);
	assert.deepEqual(model.input, ["text"]);
	assert.equal(model.reasoning, false);
});

test("snapshot parsing round-trips the cache shape and rejects bad data", () => {
	const snap = parseSnapshot({ models: extractModels(feed), fetchedAt: 1797758400000 });
	assert.ok(snap);
	assert.equal(snap.fetchedAt, 1797758400000);
	assert.deepEqual(snap.models.map((model) => model.id), expectedIds);
	assert.equal(parseSnapshot([deepseekPaid]), undefined);
	assert.equal(parseSnapshot({ models: [], fetchedAt: 1 }), undefined);
	assert.equal(parseSnapshot({ models: [deepseekPaid], fetchedAt: "soon" }), undefined);
	assert.equal(parseSnapshot({ models: [imageOnly], fetchedAt: 1 }), undefined);
	assert.equal(parseSnapshot("nope"), undefined);
});

/** Route catalog requests to a mocked handler and count calls. */
function mockFetch(handler: (init?: RequestInit) => Response | Promise<Response>) {
	const calls: string[] = [];
	const fetchMock = async (url: string | URL | Request, init?: RequestInit) => {
		calls.push(String(url));
		return handler(init);
	};
	return { fetchMock: fetchMock as unknown as typeof fetch, calls };
}

test("provider discovery, cache policy, refresh hook and failure handling", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "vultr-test-"));
	const cache = join(dir, ".cache", "vultr-models.json");
	const originalFetch = globalThis.fetch;
	const originalWarn = console.warn;
	const originalKey = process.env.VULTR_INFERENCE_API_KEY;
	let registrations: any[] = [];
	const warnings: string[] = [];
	const pi = {
		registerProvider: (name: string, config: unknown) => registrations.push({ name, config }),
		unregisterProvider: (name: string) => { registrations = registrations.filter((r) => r.name !== name); },
	};
	const start = () => vultrProvider(pi as unknown as Parameters<typeof vultrProvider>[0], dir);
	const run = async () => {
		const result = await start();
		await result.refresh;
		return result;
	};
	const ids = () => registrations.at(-1)?.config.models.map((m: any) => m.id) ?? [];
	console.warn = (message) => warnings.push(String(message));
	delete process.env.VULTR_INFERENCE_API_KEY;

	try {
		await writeFile(join(dir, "auth.json"), JSON.stringify({ vultr: { type: "api_key", key: "test-auth-key" } }));

		await t.test("cold start fetches live catalog, registers Vultr and writes cache", async () => {
			const { fetchMock, calls } = mockFetch((init) => {
				assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer test-auth-key");
				return new Response(JSON.stringify(feed));
			});
			globalThis.fetch = fetchMock;
			await run();
			assert.equal(calls.length, 1);
			assert.ok(calls[0].endsWith("/v1/models"));
			assert.equal(registrations.length, 1);
			const config = registrations[0].config;
			assert.equal(registrations[0].name, "vultr");
			assert.equal(config.name, "Vultr");
			assert.equal(config.baseUrl, "https://api.vultrinference.com/v1");
			assert.equal(config.apiKey, "test-auth-key");
			assert.equal(config.api, "openai-completions");
			assert.equal(config.authHeader, true);
			assert.equal(typeof config.refreshModels, "function");
			assert.deepEqual(ids(), expectedIds);
			assert.deepEqual(warnings, []);

			const snapshot = JSON.parse(await readFile(cache, "utf8"));
			assert.equal(snapshot.models.length, 6);
			assert.equal(typeof snapshot.fetchedAt, "number");
			if (process.platform !== "win32") assert.equal((await stat(cache)).mode & 0o777, 0o600);
		});

		await t.test("fresh cache registers immediately and background refresh re-registers only on change", async () => {
			registrations = [];
			const oldModel = chatModel("old-chat", "Old Chat");
			await writeFile(cache, JSON.stringify({ models: [oldModel], fetchedAt: Date.now() }));
			globalThis.fetch = mockFetch(() => new Response(JSON.stringify(feed))).fetchMock;
			const { refresh } = await start();
			assert.ok(refresh, "a fresh cache returns a background refresh");
			assert.deepEqual(ids(), ["old-chat"]);
			await refresh;
			assert.equal(registrations.length, 2, "changed catalog re-registers");
			assert.deepEqual(ids(), expectedIds);

			const before = registrations.length;
			const second = await start();
			assert.equal(registrations.length, before + 1, "warm cache registers on startup");
			assert.ok(second.refresh);
			await second.refresh;
			assert.equal(registrations.length, before + 1, "unchanged refresh does not re-register");
		});

		await t.test("stale cache refreshes before registering so new models appear on the next probe", async () => {
			registrations = [];
			const oldModel = chatModel("stale-chat", "Stale Chat");
			await writeFile(cache, JSON.stringify({ models: [oldModel], fetchedAt: Date.now() - 60 * 60_000 }));
			const { fetchMock, calls } = mockFetch(() => new Response(JSON.stringify(feed)));
			globalThis.fetch = fetchMock;
			const result = await start();
			assert.equal(result.refresh, undefined);
			assert.equal(calls.length, 1);
			assert.equal(registrations.length, 1);
			assert.deepEqual(ids(), expectedIds);
			const snapshot = JSON.parse(await readFile(cache, "utf8"));
			assert.ok(Date.now() - snapshot.fetchedAt < 60_000);
		});

		await t.test("stale cache outage keeps cached models and warns", async () => {
			registrations = [];
			const oldModel = chatModel("stale-chat", "Stale Chat");
			await writeFile(cache, JSON.stringify({ models: [oldModel], fetchedAt: Date.now() - 60 * 60_000 }));
			globalThis.fetch = mockFetch(() => { throw new TypeError("offline"); }).fetchMock;
			await run();
			assert.deepEqual(ids(), ["stale-chat"]);
			assert.match(warnings.at(-1)!, /Catalog refresh failed \(offline\); keeping cached models/);
		});

		await t.test("cold start failure registers nothing and warns", async () => {
			registrations = [];
			await rm(cache, { force: true });
			globalThis.fetch = mockFetch(() => new Response("down", { status: 503 })).fetchMock;
			await run();
			assert.deepEqual(registrations, []);
			assert.match(warnings.at(-1)!, /Model fetch failed \(HTTP 503\) and no cache is available/);
		});

		await t.test("cold authentication failure reports the credential problem", async () => {
			registrations = [];
			await rm(cache, { force: true });
			globalThis.fetch = mockFetch(() => new Response("denied", { status: 401 })).fetchMock;
			await run();
			assert.deepEqual(registrations, []);
			assert.match(warnings.at(-1)!, /Authentication failed \(HTTP 401\)/);
		});

		await t.test("rejected credentials withdraw cached models after background refresh", async () => {
			registrations = [];
			await writeFile(cache, JSON.stringify({ models: [chatModel("cached-chat", "Cached Chat")], fetchedAt: Date.now() }));
			let release!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			globalThis.fetch = mockFetch(async () => { await gate; return new Response("denied", { status: 401 }); }).fetchMock;
			const { refresh } = await start();
			assert.equal(registrations.length, 1, "cached models register before the network completes");
			release();
			await refresh;
			assert.deepEqual(registrations, []);
			assert.match(warnings.at(-1)!, /Authentication failed/);
		});

		await t.test("warm background refresh failure keeps cached models and warns", async () => {
			registrations = [];
			await writeFile(cache, JSON.stringify({ models: [chatModel("cached-chat", "Cached Chat")], fetchedAt: Date.now() }));
			globalThis.fetch = mockFetch(() => { throw new TypeError("offline"); }).fetchMock;
			await run();
			assert.deepEqual(ids(), ["cached-chat"]);
			assert.match(warnings.at(-1)!, /Catalog refresh failed \(offline\); keeping cached models/);
		});

		await t.test("refreshModels hook pulls the live catalog when network access is allowed", async () => {
			registrations = [];
			await writeFile(cache, JSON.stringify({ models: [chatModel("cached-chat", "Cached Chat")], fetchedAt: Date.now() }));
			globalThis.fetch = mockFetch(() => new Response(JSON.stringify({ data: [chatModel("first-chat", "First Chat")] }))).fetchMock;
			const first = await start();
			await first.refresh;
			const config = registrations.at(-1)!.config;
			const signal = new AbortController().signal;

			const refreshedModel = chatModel("fresh-chat", "Fresh Chat");
			const { fetchMock, calls } = mockFetch(() => new Response(JSON.stringify({ data: [refreshedModel] })));
			globalThis.fetch = fetchMock;
			const refreshed = await config.refreshModels({ allowNetwork: true, signal, publish: async () => true });
			assert.equal(calls.length, 1);
			assert.deepEqual(refreshed.map((m: any) => m.id), ["fresh-chat"]);
			const snapshot = JSON.parse(await readFile(cache, "utf8"));
			assert.deepEqual(snapshot.models.map((m: any) => m.id), ["fresh-chat"]);

			const offline = await config.refreshModels({ allowNetwork: false, signal, publish: async () => true });
			assert.equal(calls.length, 1, "cache-only refresh does not touch the network");
			assert.deepEqual(offline.map((m: any) => m.id), ["fresh-chat"]);

			globalThis.fetch = mockFetch(() => { throw new TypeError("offline"); }).fetchMock;
			const retained = await config.refreshModels({ allowNetwork: true, signal, publish: async () => true });
			assert.deepEqual(retained.map((m: any) => m.id), ["fresh-chat"]);
			assert.match(warnings.at(-1)!, /Catalog refresh failed \(offline\); keeping cached models/);
		});

		await t.test("missing credentials skip discovery without network calls", async () => {
			registrations = [];
			warnings.length = 0;
			delete process.env.VULTR_INFERENCE_API_KEY;
			await rm(join(dir, "auth.json"), { force: true });
			let calls = 0;
			globalThis.fetch = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
			await run();
			assert.equal(calls, 0);
			assert.deepEqual(registrations, []);
			assert.match(warnings.at(-1)!, /No API key found/);
		});
	} finally {
		globalThis.fetch = originalFetch;
		console.warn = originalWarn;
		if (originalKey === undefined) delete process.env.VULTR_INFERENCE_API_KEY;
		else process.env.VULTR_INFERENCE_API_KEY = originalKey;
		await rm(dir, { recursive: true, force: true });
	}
});

test("pool wrapper supplies the catalog key and registers the pick command", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "vultr-pool-test-"));
	const poolDir = join(dir, "vultr-pool");
	const script = join(poolDir, "vultr-pool");
	const originalFetch = globalThis.fetch;
	const originalWarn = console.warn;
	const originalKey = process.env.VULTR_INFERENCE_API_KEY;
	const warnings: string[] = [];
	let registrations: any[] = [];
	const authHeaders: string[] = [];
	const pi = {
		registerProvider: (name: string, config: unknown) => registrations.push({ name, config }),
		unregisterProvider: (name: string) => { registrations = registrations.filter((r) => r.name !== name); },
	};
	console.warn = (message) => warnings.push(String(message));
	delete process.env.VULTR_INFERENCE_API_KEY;
	t.after(async () => {
		globalThis.fetch = originalFetch;
		console.warn = originalWarn;
		if (originalKey === undefined) delete process.env.VULTR_INFERENCE_API_KEY;
		else process.env.VULTR_INFERENCE_API_KEY = originalKey;
		await rm(dir, { recursive: true, force: true });
	});

	await mkdir(poolDir, { recursive: true });
	await writeFile(script, "#!/usr/bin/env bash\nprintf '%s\\n' 'pool-key-one'\n");
	globalThis.fetch = mockFetch((init) => {
		authHeaders.push(String((init?.headers as Record<string, string>).Authorization));
		return new Response(JSON.stringify(feed));
	}).fetchMock;

	await vultrProvider(pi as unknown as Parameters<typeof vultrProvider>[0], dir);
	assert.deepEqual(authHeaders, ["Bearer pool-key-one"]);
	assert.equal(registrations.length, 1);
	const config = registrations[0].config;
	assert.equal(config.apiKey, poolCommand(script));
	assert.match(config.apiKey, /^!(?:bash|"[A-Za-z]:\/[^"\n]+\/Git\/bin\/bash\.exe") "/);
	assert.deepEqual(warnings, []);

	await writeFile(script, "#!/usr/bin/env bash\nprintf '%s\\n' 'pool-key-two'\n");
	const refreshed = await config.refreshModels({
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async () => true,
	});
	assert.deepEqual(authHeaders, ["Bearer pool-key-one", "Bearer pool-key-two"]);
	assert.deepEqual(refreshed.map((model: any) => model.id), expectedIds);
});
