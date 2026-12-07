import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

process.env.WEB_SEARCH_BACKEND = "searxng";
process.env.SEARXNG_URL = "https://search.example.test/internal";
const { default: registerWebSearch } = await import("../extensions/web-search.ts");

type Execute = (id: string, params: { query: string; count: number }, signal: AbortSignal,
		onUpdate: undefined, ctx: { ui: { setStatus: () => void } }) => Promise<{ details: unknown }>;

test("uses only the selected SearXNG instance and returns normal web results", async (t) => {
	let execute: Execute | undefined;
	registerWebSearch({
		on() {},
		registerCommand() {},
		registerTool(tool: { name: string; execute: Execute }) {
			if (tool.name === "web_search") execute = tool.execute;
		},
	} as unknown as ExtensionAPI);
	assert.ok(execute);
	const ctx = { ui: { setStatus() {} } };
	const request = t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response(JSON.stringify({
		results: [
			{ title: "Invalid", url: "file:///private" },
			{ title: "Userinfo", url: "https://user:placeholder@docs.example.test/" },
			{ title: "Docs", url: "https://docs.example.test/", content: "Example" },
			{ title: "Extra", url: "https://extra.example.test/" },
		],
	})));
	const response = await execute("search", { query: "API & docs", count: 1 }, new AbortController().signal, undefined, ctx);
	assert.deepEqual(response.details, {
		query: "API & docs",
		backend: "searxng",
		results: [{ title: "Docs", url: "https://docs.example.test/", snippet: "Example" }],
	});
	const call = request.mock.calls[0];
	assert.equal(String(call.arguments[0]), "https://search.example.test/internal/search");
	assert.equal(call.arguments[1]?.method, "POST");
	assert.equal(String(call.arguments[1]?.body), "q=API+%26+docs&format=json");
	assert.equal(call.arguments[1]?.credentials, "omit");
	assert.equal(call.arguments[1]?.referrerPolicy, "no-referrer");
	assert.deepEqual(call.arguments[1]?.headers, { Accept: "application/json" });
	assert.equal(call.arguments[1]?.redirect, "error");

	request.mock.mockImplementation(async () => new Response(null, { status: 403 }));
	await assert.rejects(execute("search", { query: "private", count: 1 }, new AbortController().signal, undefined, ctx), /HTTP 403/);
	assert.equal(request.mock.callCount(), 2);

	const abort = new AbortController();
	request.mock.mockImplementation((_input, init) => new Promise<Response>((_resolve, reject) => {
		assert.ok(init?.signal);
		init.signal.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
	}));
	const pending = execute("search", { query: "cancel", count: 1 }, abort.signal, undefined, ctx);
	assert.equal(request.mock.callCount(), 3);
	abort.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal(request.mock.callCount(), 3);

	const unsafeEndpoints = [
		"https://user:placeholder@search.example.test/",
		"https://search.example.test/?auth=placeholder",
		"http://search.example.test/",
	];
	for (const endpoint of unsafeEndpoints) {
		process.env.SEARXNG_URL = endpoint;
		await assert.rejects(
			execute("search", { query: "private", count: 1 }, new AbortController().signal, undefined, ctx),
			/Set SEARXNG_URL/,
		);
	}
	assert.equal(request.mock.callCount(), 3);
});
