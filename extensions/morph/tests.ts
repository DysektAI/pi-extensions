import assert from "node:assert/strict";
import { chmod, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	extractModels,
	extractPricing,
	indexPricing,
	morphProvider,
	parseSnapshot,
	toPiModel,
} from "./provider.ts";

const known = { id: "morph-kimik3" };
const chatParams = ["tools", "reasoning", "max_tokens"];

/** Feed-shaped row: USD per token, with limits and modalities as the public endpoint serves them. */
function priceRow(id: string, prompt: string, completion: string, options: { cached?: string; context?: number; maxOut?: number; images?: boolean; reasoning?: boolean; ready?: boolean } = {}) {
	const inputModalities: unknown[] = [{
		type: "text",
		supported_inputs: { max_context_length: { value: options.context ?? 1_048_576, unit: "token" } },
		pricing: [
			{ type: "prompt", unit: "token", cost_usd: prompt },
			...(options.cached ? [{ type: "cached_prompt", unit: "token", cost_usd: options.cached, implicit: true }] : []),
			{ type: "cache_write", unit: "token", cost_usd: "0", implicit: true },
		],
	}];
	if (options.images) inputModalities.push({ type: "image" });
	return {
		id,
		is_ready: options.ready ?? true,
		input_modalities: inputModalities,
		output_modalities: [{
			type: "text",
			max_length: { value: options.maxOut ?? 1_048_576, unit: "token" },
			supported_parameters: options.reasoning === false ? {} : { reasoning: { type: "boolean" }, tools: { type: "boolean" } },
			pricing: [{ type: "completion", unit: "token", cost_usd: completion }],
		}],
	};
}

const feed = {
	data: [
		priceRow("morph-kimik31", "0.0000025", "0.000014", { cached: "0.00000029", images: true }),
		priceRow("morph-kimik3", "0.0000025", "0.000014", { cached: "0.00000029", images: true }),
		priceRow("morph-glm53-744b", "0.00000168", "0.00000528", { cached: "0.000000312" }),
		priceRow("morph-dsv41flash-1214", "0.00000012", "0.0000008", { cached: "0.000000008", images: true }),
		priceRow("morph-dsv41flash-abliterated", "0.0000003", "0.0000012", { cached: "0.00000003", images: true }),
		// Not chat models: no completion price (Reflex decisions) or audio output.
		{ id: "reflex", is_ready: true, input_modalities: [{ type: "text", pricing: [{ type: "prompt", cost_usd: "0.000000042" }] }], output_modalities: [{ type: "decisions" }] },
		{ id: "morph-transcribe", is_ready: true, input_modalities: [{ type: "audio", pricing: [{ type: "prompt", cost_usd: "0.00005" }] }], output_modalities: [{ type: "transcription" }] },
		priceRow("morph-retired", "0.000001", "0.000002", { ready: false }),
	],
};

const pricing = indexPricing(extractPricing(feed));
const withUnverified = { includeUnverified: true, includePrivileged: false };
const withPrivileged = { includeUnverified: false, includePrivileged: true };

test("catalog validation rejects malformed entries in live and cached shapes", () => {
	for (const entries of [[null], [{ id: "" }], [{ id: "  " }], [{ id: 3 }], [known, null], [{ ...known, name: {} }]]) {
		assert.deepEqual(extractModels(entries), []);
		assert.deepEqual(extractModels({ data: entries }), []);
	}
	assert.deepEqual(extractModels([known]), [known]);
	assert.deepEqual(extractModels({ data: [known] }), [known]);
	assert.deepEqual(extractModels({ data: "bad" }), []);
});

test("pricing feed normalizes per-Mtok costs, limits and modalities", () => {
	const rows = extractPricing(feed);
	assert.deepEqual(rows.map((row) => row.id), ["morph-dsv41flash-1214", "morph-dsv41flash-abliterated", "morph-glm53-744b", "morph-kimik3", "morph-kimik31"]);
	const current = indexPricing(rows)["morph-dsv41flash-1214"];
	assert.equal(current.input, 0.12);
	assert.equal(current.output, 0.8);
	assert.equal(current.cacheRead, 0.008);
	assert.deepEqual(current.inputTypes, ["text", "image"]);
	assert.equal(current.reasoning, true);
	const kimi = indexPricing(rows)["morph-kimik31"];
	assert.equal(kimi.input, 2.5);
	assert.equal(kimi.output, 14);
	assert.equal(kimi.cacheRead, 0.29);
	assert.equal(kimi.cacheWrite, 0);
	assert.equal(kimi.contextWindow, 1_048_576);
	assert.deepEqual(kimi.inputTypes, ["text", "image"]);
	assert.equal(kimi.reasoning, true);
	assert.equal(indexPricing(rows)["morph-glm53-744b"].reasoning, true);
	assert.deepEqual(indexPricing(rows)["morph-glm53-744b"].inputTypes, ["text"]);
	assert.deepEqual(extractPricing(extractPricing(feed), true), rows, "cache round-trips keep normalized rows");
	assert.equal(extractPricing({ data: "bad" }).length, 0);
	assert.equal(extractPricing([null, { id: "" }, { id: "x" }]).length, 0);
	assert.equal(extractPricing([priceRow("morph-retired", "0.000001", "0.000002", { ready: false })]).length, 0);
});

test("only curated chat models register by default", () => {
	for (const id of ["unknown-paid", "toString", "__proto__", "auto", "morph-v3-fast", "morph-v3-large", "morph-compactor", "morph-warp-grep-v2.1", "kimi-latest", "deepseek-flash-latest", "morph-dsv41flash-1017-fast", "morph-dsv41flash-1214-fast"]) {
		assert.equal(toPiModel({ id }), undefined, `${id} must not be listed`);
	}
	for (const id of ["morph-kimik3", "morph-kimik3-fast", "morph-kimik31", "morph-ergo", "morph-qwen4-35b-a3b", "morph-dsv41flash", "morph-dsv41flash-1214", "morph-dsv41flash-1017"]) {
		const model = toPiModel({ id });
		assert.ok(model, `${id} must be listed`);
		assert.ok(model.cost.input > 0);
		assert.equal(model.compat.maxTokensField, "max_tokens");
		assert.equal(model.maxTokens, 32_768, "requests stay at the fleet's generation cap");
	}
	const kimi = toPiModel({ id: "morph-kimik3" });
	assert.deepEqual(kimi?.input, ["text", "image"]);
	assert.deepEqual(kimi?.input.map(String), ["text", "image"]);
	const current = toPiModel({ id: "morph-dsv41flash-1214" }, pricing);
	assert.equal(current?.name, "DeepSeek V4.1 Flash 1214 (Morph)");
	assert.equal(current?.cost.input, 0.12);
	assert.equal(current?.cost.cacheRead, 0.008);
	assert.deepEqual(current?.input, ["text", "image"]);
	assert.equal(current?.reasoning, true);
});

test("pricing feed overrides the curated price snapshot", () => {
	const glm = toPiModel({ id: "morph-glm53-744b" }, pricing);
	assert.equal(glm?.cost.input, 1.68);
	assert.equal(glm?.cost.output, 5.28);
	assert.equal(glm?.cost.cacheRead, 0.312);
	const offline = toPiModel({ id: "morph-glm53-744b" });
	assert.equal(offline?.cost.input, 1.68, "the snapshot matches the feed for offline use");
	const overridden = toPiModel({ id: "morph-glm53-744b" }, indexPricing([{ id: "morph-glm53-744b", input: 9, output: 7, cacheRead: 1, cacheWrite: 0 }]));
	assert.equal(overridden?.cost.input, 9);
	assert.equal(overridden?.cost.output, 7);
});

test("thinkingLevelMap hides the effort values each model rejects", () => {
	const kimi = toPiModel({ id: "morph-kimik31" });
	assert.equal(kimi?.thinkingLevelMap?.minimal, null, "Kimi rejects reasoning_effort=minimal");
	assert.equal(kimi?.thinkingLevelMap?.low, "low");
	assert.equal(kimi?.thinkingLevelMap?.max, "max");
	const qwen = toPiModel({ id: "morph-qwen4-35b-a3b" });
	assert.equal(qwen?.thinkingLevelMap?.off, null, "Qwen4 rejects reasoning_effort=none");
	assert.equal(qwen?.thinkingLevelMap?.minimal, null);
	assert.equal(qwen?.thinkingLevelMap?.high, "high");
	const glm = toPiModel({ id: "morph-glm53-744b" });
	assert.equal(glm?.thinkingLevelMap?.off, "none");
	assert.equal(glm?.thinkingLevelMap?.minimal, "minimal");
});

test("approval-gated models need the privileged opt-in", () => {
	for (const id of ["morph-dsv41flash-abliterated", "morph-dsv41flash-1214-abliterated"]) {
		assert.equal(toPiModel({ id }), undefined);
		const gated = toPiModel({ id }, pricing, withPrivileged);
		assert.ok(gated);
		assert.equal(gated.cost.input, 0.3);
		assert.deepEqual(gated.input, ["text", "image"]);
	}
});

test("priced new chat models are discovered without opt-in", () => {
	const id = "new-chat";
	const prices = indexPricing([{ id, input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }]);
	assert.equal(toPiModel({ id, supported_parameters: chatParams }, prices)?.cost.output, 2);
	assert.equal(toPiModel({ id }, prices), undefined);
});

test("unverified opt-in explicitly labels unavailable costs", () => {
	const tier = { id: "morph-dsv41flash-1017-fast", supported_parameters: chatParams };
	assert.equal(toPiModel(tier), undefined);
	const model = toPiModel(tier, pricing, withUnverified);
	assert.ok(model);
	assert.equal(model.cost.input, 0);
	assert.equal(model.cost.output, 0);
	assert.match(model.name, /\(Morph, unverified pricing; cost excluded from totals\)$/);
	assert.equal(model.reasoning, true);
	assert.equal(model.thinkingLevelMap?.off, "none");
	assert.equal(toPiModel({ id: "morph-compactor" }, pricing, withUnverified), undefined, "tool models stay hidden even with the opt-in");
	const max = toPiModel({ id: "morph-dsv41flash-1017-ultrafast", supported_parameters: chatParams }, indexPricing([{ id: "morph-dsv41flash-1017-ultrafast", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, maxTokens: 1_048_576, contextWindow: 262_144 }]), withUnverified);
	assert.equal(max?.maxTokens, 32_768);
	assert.equal(max?.contextWindow, 262_144);
});

test("pricing rejects invalid units, negative and missing costs, ambiguous tiers and cache-shaped live rows", () => {
	const fresh = () => priceRow("priced", "0.000002", "0.000004", { cached: "0.000001" });
	const wrongUnit = fresh();
	(wrongUnit.input_modalities[0] as { pricing: { unit: string }[] }).pricing[0].unit = "request";
	assert.deepEqual(extractPricing([wrongUnit]), []);
	for (const cost of ["-0.1", "Infinity", "", "invalid", "1e300", "0x01", "1e-100", "1e-400"]) {
		assert.deepEqual(extractPricing([priceRow("bad", cost, "0.000004", { cached: "0.000001" })]), []);
	}
	assert.deepEqual(extractPricing([priceRow("missing-cache", "0.000002", "0.000004")]), []);
	assert.deepEqual(extractPricing([fresh(), priceRow("priced", "0.000003", "0.000004", { cached: "0.000001" })]), []);
	const normalized = extractPricing([fresh()]);
	assert.deepEqual(extractPricing(normalized), [], "live endpoint must use explicit unit-bearing feed rows");
	assert.deepEqual(extractPricing([{ ...normalized[0], output: -1 }], true), []);
	assert.deepEqual(extractPricing([{ ...normalized[0], cacheRead: undefined }], true), []);
	assert.deepEqual(extractPricing(normalized, true), normalized);
	assert.deepEqual(extractPricing([{ ...normalized[0], output: "1e-400" }], true), []);
	const explicitZero = extractPricing([priceRow("free", "0e-400", "0", { cached: "0" })]);
	assert.equal(explicitZero.length, 1);
	assert.equal(explicitZero[0].input, 0);
	assert.equal(explicitZero[0].output, 0);
	assert.equal(explicitZero[0].cacheRead, 0);
	assert.equal(extractPricing([{ ...normalized[0], output: "0e-400" }], true)[0]?.output, 0);
	// The final duplicate-ID filter must cover normalized cache rows as well.
	assert.deepEqual(parseSnapshot({ models: [{ id: "priced" }], pricing: [...normalized, { ...normalized[0], input: 9 }] })?.pricing, []);
	assert.deepEqual(extractPricing([...normalized, { ...normalized[0], id: " priced ", output: -1 }], true), []);
	const noReasoning = extractPricing([priceRow("no-reasoning", "0.000002", "0.000004", { cached: "0.000001", reasoning: false })]);
	assert.equal(parseSnapshot({ models: [{ id: "no-reasoning" }], pricing: noReasoning })?.pricing[0]?.reasoning, false);
});

test("invalid token limits are ignored in both live and cached price rows", () => {
	for (const limit of [
		{ unit: "request", value: 262_144 },
		{ unit: "token", value: 0 },
		{ unit: "token", value: -1 },
		{ unit: "token", value: 1.5 },
		{ unit: "token", value: "0x100" },
		{ unit: "token", value: Number.MAX_SAFE_INTEGER + 1 },
	]) {
		const row = priceRow("priced", "0.000002", "0.000004", { cached: "0.000001" });
		(row.input_modalities[0] as { supported_inputs: { max_context_length: unknown } }).supported_inputs.max_context_length = limit;
		(row.output_modalities[0] as { max_length: unknown }).max_length = limit;
		const [normalized] = extractPricing([row]);
		assert.ok(normalized);
		assert.equal(normalized.contextWindow, undefined);
		assert.equal(normalized.maxTokens, undefined);
		if (limit.unit === "token") {
			const [cached] = extractPricing([{ ...normalized, contextWindow: limit.value, maxTokens: limit.value }], true);
			assert.equal(cached?.contextWindow, undefined);
			assert.equal(cached?.maxTokens, undefined);
		}
	}
});

test("snapshot parsing accepts the current shape and the legacy bare array", () => {
	const current = parseSnapshot({ models: [known], pricing: extractPricing(feed) });
	assert.deepEqual(current?.models, [known]);
	assert.equal(current?.pricing.length, 5);
	const legacy = parseSnapshot([known]);
	assert.deepEqual(legacy, { models: [known], pricing: [] });
	assert.equal(parseSnapshot({ models: "bad" }), undefined);
	assert.equal(parseSnapshot("nope"), undefined);
});

/** Route catalog and pricing requests separately; every test drives real cache/auth files. */
function mockFetch(handlers: { catalog: (init?: RequestInit) => Response | Promise<Response>; pricing?: () => Response | Promise<Response> }) {
	const calls: string[] = [];
	const fetchMock = async (url: string | URL | Request, init?: RequestInit) => {
		const target = String(url);
		calls.push(target);
		if (target.includes("morphllm.com/api/models/json")) {
			return handlers.pricing ? handlers.pricing() : new Response(JSON.stringify(feed));
		}
		return handlers.catalog(init);
	};
	return { fetchMock: fetchMock as unknown as typeof fetch, calls };
}

test("provider discovery, credential rejection and outage fallback", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "morph-test-"));
	const cache = join(dir, ".cache", "morph-models.json");
	const originalFetch = globalThis.fetch;
	const originalWarn = console.warn;
	const originalKey = process.env.MORPH_API_KEY;
	const originalUnverified = process.env.MORPH_INCLUDE_UNVERIFIED;
	const originalPrivileged = process.env.MORPH_INCLUDE_PRIVILEGED;
	let registrations: any[] = [];
	const warnings: string[] = [];
	const pi = {
		registerProvider: (name: string, config: unknown) => registrations.push({ name, config }),
		unregisterProvider: (name: string) => { registrations = registrations.filter((r) => r.name !== name); },
	};
	const start = () => morphProvider(pi as unknown as Parameters<typeof morphProvider>[0], dir);
	const run = async () => {
		const result = await start();
		await result.refresh;
		return result;
	};
	const ids = () => registrations.at(-1)?.config.models.map((m: any) => m.id) ?? [];
	console.warn = (message) => warnings.push(String(message));
	delete process.env.MORPH_INCLUDE_UNVERIFIED;
	delete process.env.MORPH_INCLUDE_PRIVILEGED;
	process.env.MORPH_API_KEY = "test-env-key";
	try {
		await writeFile(join(dir, "auth.json"), JSON.stringify({ morph: { type: "api_key", key: "test-auth-key" } }));
		await t.test("successful live and cached discovery silently filters unknown, privileged and tool models", async () => {
			globalThis.fetch = mockFetch({
				catalog: (init) => {
					assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer test-auth-key");
					return new Response(JSON.stringify({
						data: [
							{ id: "morph-kimik31", supported_parameters: chatParams },
							{ id: "morph-glm53-744b", supported_parameters: chatParams },
							known,
							{ id: "unknown-paid", supported_parameters: chatParams },
							{ id: "morph-dsv41flash-abliterated", supported_parameters: chatParams },
							{ id: "morph-v3-fast" },
						],
					}));
				},
			}).fetchMock;
			await run();
			assert.equal(registrations[0].name, "morph");
			assert.equal(registrations[0].config.apiKey, "test-auth-key");
			assert.deepEqual(ids(), ["morph-kimik31", "morph-glm53-744b", known.id]);
			assert.deepEqual(warnings, []);

			const { refresh } = await start();
			assert.ok(refresh, "a warm start refreshes the catalog in the background");
			assert.deepEqual(ids(), ["morph-kimik31", "morph-glm53-744b", known.id]);
			await refresh;
			assert.equal(registrations.length, 2, "an unchanged refresh does not re-register models");
			assert.deepEqual(warnings, []);
		});
		await t.test("cache holds both the catalog and normalized pricing", async () => {
			const snapshot = JSON.parse(await readFile(cache, "utf8"));
			assert.equal(snapshot.models.length, 6);
			assert.deepEqual(snapshot.pricing.map((row: any) => row.id), ["morph-dsv41flash-1214", "morph-dsv41flash-abliterated", "morph-glm53-744b", "morph-kimik3", "morph-kimik31"]);
			if (process.platform !== "win32") {
				assert.equal((await stat(cache)).mode & 0o777, 0o600);
				assert.equal((await stat(join(dir, ".cache"))).mode & 0o777, 0o700);
			}
		});
		await t.test("live prices reach the registered models", async () => {
			const registered = registrations.at(-1)!.config.models;
			assert.equal(registered.find((m: any) => m.id === "morph-kimik31")?.cost.input, 2.5);
			const glm = registered.find((m: any) => m.id === "morph-glm53-744b");
			assert.equal(glm?.cost.input, 1.68);
			assert.equal(glm?.cost.cacheRead, 0.312);
		});
		await t.test("pricing outage still registers the catalog with last-known prices", async () => {
			registrations = [];
			globalThis.fetch = mockFetch({
				catalog: () => new Response(JSON.stringify({ data: [known] })),
				pricing: () => { throw new TypeError("pricing offline"); },
			}).fetchMock;
			await run();
			assert.deepEqual(ids(), [known.id]);
			assert.equal(registrations.at(-1)!.config.models[0].cost.input, 2.5);
		});
		await t.test("pricing-only failure preserves verified cached rates while catalog refreshes", async () => {
			registrations = [];
			const priced = priceRow(known.id, "0.000009", "0.000007", { cached: "0.000001" });
			globalThis.fetch = mockFetch({
				catalog: () => new Response(JSON.stringify({ data: [known] })),
				pricing: () => new Response(JSON.stringify({ data: [priced] })),
			}).fetchMock;
			await run();
			const lastGood = JSON.parse(await readFile(cache, "utf8")).pricing;
			assert.equal(registrations.at(-1)!.config.models[0].cost.input, 9);
			for (const pricing of [
				() => { throw new TypeError("pricing offline"); },
				() => new Response(JSON.stringify({ data: "malformed" })),
				() => new Response(JSON.stringify({ data: [] })),
			]) {
				globalThis.fetch = mockFetch({ catalog: () => new Response(JSON.stringify({ data: [known] })), pricing }).fetchMock;
				await run();
				assert.deepEqual(JSON.parse(await readFile(cache, "utf8")).pricing, lastGood);
				assert.equal(registrations.at(-1)!.config.models[0].cost.input, 9);
			}
			const warningsBeforePartial = warnings.length;
			globalThis.fetch = mockFetch({
				catalog: () => new Response(JSON.stringify({ data: [known, { id: "morph-kimik31" }, { id: "morph-ergo" }] })),
				pricing: () => new Response(JSON.stringify({ data: [priceRow("morph-kimik31", "0.0000025", "0.000014", { cached: "0.00000029" })] })),
			}).fetchMock;
			await run();
			assert.equal(registrations.at(-1)!.config.models[0].cost.input, 9, "partial feed retains still-discovered cached rate");
			assert.equal(registrations.at(-1)!.config.models.find((m: any) => m.id === "morph-ergo")?.cost.input, 1);
			assert.equal(warnings.slice(warningsBeforePartial).filter((message) => /last-known cached estimates/.test(message)).length, 1);
			assert.equal(warnings.slice(warningsBeforePartial).filter((message) => /curated snapshot estimates/.test(message)).length, 1);
			globalThis.fetch = mockFetch({
				catalog: () => new Response(JSON.stringify({ data: [known] })),
				pricing: () => new Response(JSON.stringify({ data: [priceRow(known.id, "0.0000025", "0.000014", { cached: "0.00000029" })] })),
			}).fetchMock;
			await run();
			assert.equal(registrations.at(-1)!.config.models[0].cost.input, 2.5, "recovery replaces stale rates");
		});
		await t.test("existing readable cache is tightened and refreshed", async () => {
			await writeFile(cache, JSON.stringify([{ id: "old-model" }]));
			if (process.platform !== "win32") {
				await chmod(cache, 0o644);
				assert.equal((await stat(cache)).mode & 0o777, 0o644);
			}
			globalThis.fetch = mockFetch({ catalog: () => new Response(JSON.stringify({ data: [known] })) }).fetchMock;
			await run();
			const snapshot = JSON.parse(await readFile(cache, "utf8"));
			assert.deepEqual(snapshot.models, [known]);
			assert.deepEqual(snapshot.pricing.map((row: any) => row.id), ["morph-dsv41flash-1214", "morph-dsv41flash-abliterated", "morph-glm53-744b", "morph-kimik3", "morph-kimik31"]);
			if (process.platform !== "win32") assert.equal((await stat(cache)).mode & 0o777, 0o600);
			assert.match(warnings.at(-1)!, /Catalog has no verified chat models/);
		});
		await t.test("Windows cache branch creates and replaces content without POSIX chmod", async (windowsTest) => {
			const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
			const probe = await open(cache, "r");
			const handlePrototype = Object.getPrototypeOf(probe);
			await probe.close();
			const chmodMock = windowsTest.mock.method(handlePrototype, "chmod", async () => {
				throw Object.assign(new Error("Windows writable-handle reopen fails"), { code: "EBUSY" });
			});
			try {
				Object.defineProperty(process, "platform", { ...platform, value: "win32" });
				await rm(cache);
				await run();
				assert.deepEqual(JSON.parse(await readFile(cache, "utf8")).models, [known]);
				await writeFile(cache, JSON.stringify([{ id: "old-model-with-longer-content" }]));
				await run();
				assert.deepEqual(JSON.parse(await readFile(cache, "utf8")).models, [known]);
			} finally {
				Object.defineProperty(process, "platform", platform);
				chmodMock.mock.restore();
			}
		});
		for (const status of [401, 403]) {
			await t.test(`HTTP ${status} withdraws cached models once the refresh is rejected`, { timeout: 2000 }, async () => {
				registrations = [];
				await writeFile(cache, JSON.stringify({ models: [known], pricing: [] }));
				let release!: () => void;
				const gate = new Promise<void>((resolve) => { release = resolve; });
				globalThis.fetch = mockFetch({
					catalog: async () => { await gate; return new Response("rejected", { status }); },
				}).fetchMock;
				const { refresh } = await start();
				assert.equal(registrations.length, 1, "the cached catalog registers without waiting for the network");
				release();
				await refresh;
				assert.deepEqual(registrations, []);
				assert.match(warnings.at(-1)!, /Authentication failed/);
			});
			await t.test(`HTTP ${status} without a cache registers no curated models`, async () => {
				registrations = [];
				await rm(cache);
				globalThis.fetch = mockFetch({ catalog: () => new Response("rejected", { status }) }).fetchMock;
				await run();
				assert.deepEqual(registrations, []);
				assert.match(warnings.at(-1)!, /Authentication failed/);
				await writeFile(cache, JSON.stringify({ models: [known], pricing: [] }));
			});
		}
		await t.test("outage uses validated cache", async () => {
			registrations = [];
			globalThis.fetch = mockFetch({ catalog: () => { throw new TypeError("offline"); } }).fetchMock;
			await run();
			assert.deepEqual(ids(), [known.id]);
			assert.match(warnings.at(-1)!, /Catalog refresh failed \(offline\); keeping cached models/);
		});
		await t.test("malformed live payload does not overwrite valid cache", async () => {
			registrations = [];
			globalThis.fetch = mockFetch({ catalog: () => new Response(JSON.stringify({ data: [null] })) }).fetchMock;
			await run();
			assert.deepEqual(JSON.parse(await readFile(cache, "utf8")).models, [known]);
			assert.equal(registrations[0].config.models[0].id, known.id);
		});
		await t.test("malformed live and cached catalogs use curated fallback", async () => {
			registrations = [];
			await writeFile(cache, "[null]");
			await run();
			assert.equal(registrations[0].config.models.length, 7);
			assert.ok(registrations[0].config.models.every((m: any) => m.cost.input > 0));
			assert.ok(registrations[0].config.models.every((m: any) => !/unverified/.test(m.name)));
		});
		for (const unsupported of [[{ id: "unknown-paid" }], [{ id: "morph-v3-fast" }, { id: "morph-compactor" }]]) {
			await t.test("live unsupported-only catalog does not advertise absent models", async () => {
				registrations = [];
				globalThis.fetch = mockFetch({ catalog: () => new Response(JSON.stringify({ data: unsupported })) }).fetchMock;
				await run();
				assert.deepEqual(registrations, []);
			});
			await t.test("cached unsupported-only catalog during outage does not advertise absent models", async () => {
				registrations = [];
				globalThis.fetch = mockFetch({ catalog: () => { throw new TypeError("offline"); } }).fetchMock;
				await run();
				assert.deepEqual(registrations, []);
			});
			await t.test("rejected credentials cannot enable curated models with unsupported cache", async () => {
				registrations = [];
				globalThis.fetch = mockFetch({ catalog: () => new Response("denied", { status: 401 }) }).fetchMock;
				await run();
				assert.deepEqual(registrations, []);
			});
		}
		for (const payload of [[], { data: [] }]) {
			await t.test("valid empty live and cached catalogs are authoritative", async () => {
				registrations = [];
				globalThis.fetch = mockFetch({ catalog: () => new Response(JSON.stringify(payload)) }).fetchMock;
				await run();
				assert.deepEqual(registrations, []);
				assert.deepEqual(JSON.parse(await readFile(cache, "utf8")).models, []);
				globalThis.fetch = mockFetch({ catalog: () => { throw new TypeError("offline"); } }).fetchMock;
				await run();
				assert.deepEqual(registrations, []);
			});
		}
		await t.test("malformed payload shape without a valid cache uses curated fallback", async () => {
			registrations = [];
			await rm(cache);
			globalThis.fetch = mockFetch({ catalog: () => new Response(JSON.stringify({ data: "invalid" })) }).fetchMock;
			await run();
			assert.equal(registrations[0].config.models.length, 7);
		});
		await t.test("MORPH_INCLUDE_PRIVILEGED lists approval-gated models", async () => {
			registrations = [];
			process.env.MORPH_INCLUDE_PRIVILEGED = "1";
			globalThis.fetch = mockFetch({
				catalog: () => new Response(JSON.stringify({ data: [
					{ id: "morph-dsv41flash-abliterated", supported_parameters: chatParams },
					known,
				] })),
			}).fetchMock;
			await run();
			assert.deepEqual(ids(), ["morph-dsv41flash-abliterated", known.id]);
			assert.equal(registrations[0].config.models[0].cost.input, 0.3);
			delete process.env.MORPH_INCLUDE_PRIVILEGED;
		});
		await t.test("MORPH_INCLUDE_UNVERIFIED explicitly labels cost placeholders", async () => {
			registrations = [];
			process.env.MORPH_INCLUDE_UNVERIFIED = "1";
			const warningsBefore = warnings.length;
			globalThis.fetch = mockFetch({
				catalog: () => new Response(JSON.stringify({ data: [
					{ id: "morph-dsv41flash-1017-fast", supported_parameters: chatParams },
					{ id: "morph-compactor" },
					known,
				] })),
			}).fetchMock;
			await run();
			assert.deepEqual(ids(), ["morph-dsv41flash-1017-fast", known.id]);
			assert.equal(registrations.at(-1)!.config.models[0].cost.input, 0);
			assert.match(registrations.at(-1)!.config.models[0].name, /unverified/);
			assert.equal(warnings.length, warningsBefore);
			delete process.env.MORPH_INCLUDE_UNVERIFIED;
		});
		await t.test("no credentials skips discovery", async () => {
			registrations = [];
			delete process.env.MORPH_API_KEY;
			await rm(join(dir, "auth.json"));
			let calls = 0;
			globalThis.fetch = (async () => { calls++; return new Response("[]"); }) as unknown as typeof fetch;
			await run();
			assert.equal(calls, 0);
			assert.deepEqual(registrations, []);
		});
	} finally {
		globalThis.fetch = originalFetch;
		console.warn = originalWarn;
		if (originalKey === undefined) delete process.env.MORPH_API_KEY;
		else process.env.MORPH_API_KEY = originalKey;
		if (originalUnverified === undefined) delete process.env.MORPH_INCLUDE_UNVERIFIED;
		else process.env.MORPH_INCLUDE_UNVERIFIED = originalUnverified;
		if (originalPrivileged === undefined) delete process.env.MORPH_INCLUDE_PRIVILEGED;
		else process.env.MORPH_INCLUDE_PRIVILEGED = originalPrivileged;
		await rm(dir, { recursive: true, force: true });
	}
});
