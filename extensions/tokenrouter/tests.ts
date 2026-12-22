/**
 * TokenRouter Extension Tests
 *
 * Pure metadata helpers live in `./pure.ts` and are shared with
 * `tokenrouter-provider.ts`, so tests never keep a second copy of production
 * logic.
 *
 * Covers:
 * 1. Catalogue parsing (chat-model filter, envelope/array/garbage unwrapping)
 * 2. Title formatting
 * 3. Reasoning detection — live-verified positive families
 * 4. Reasoning detection — live-verified negative ids
 * 5. Reasoning overrides (both directions, precedence, case-insensitivity)
 * 6. Image-input detection
 * 7. Context windows
 * 8. Thinking-level maps
 * 9. Full `toPiModel` descriptor wiring
 *
 * The "verified" ids below were probed on 2026-09-21 against
 * https://api.tokenrouter.com/v1/chat/completions with `reasoning_effort:
 * "high"`; positives returned a separate reasoning field, negatives did not.
 * (The xiaomi/mimo-v2.6-* ids were re-verified on 2026-09-23: all three
 * variants return a separate `reasoning` field, and the upstream accepts the
 * full effort enum none|minimal|low|medium|high|xhigh|max.)
 *
 * Run with:
 *   node --test extensions/tokenrouter/tests.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import tokenrouterProvider from "../tokenrouter-provider.ts";
import { poolCommand } from "../_shared/pool-credential.ts";

import {
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_OUTPUT_TOKENS,
	IMAGE_EXCLUSIONS,
	IMAGE_PATTERNS,
	REASONING_HEURISTICS,
	REASONING_OVERRIDES,
	TOKENROUTER_ANTHROPIC_BASE_URL,
	extractModels,
	getContextWindow,
	getMaxTokens,
	getThinkingLevelMap,
	isAdaptiveThinkingModel,
	isAnthropicOnlyModel,
	isChatModel,
	isReasoningModel,
	isServableModel,
	needsThinkingTokenBudget,
	supportsImages,
	titleize,
	toPiModel,
} from "./pure.ts";

// Reasoning-capable ids verified against the live TokenRouter API.
const VERIFIED_REASONING = [
	"deepseek/deepseek-v4-flash",
	"deepseek/deepseek-v4.1-flash",
	"deepseek/deepseek-v3.2",
	"anthropic/claude-opus-5-huo",
	"anthropic/claude-fable-5-huo",
	"claude-haiku-4-5",
	"qwen/qwen3.5-9b",
	"qwen/qwen3.5-flash",
	"qwen/qwen3.5-397b-a17b",
	"qwen3.6-flash",
	"qwen/qwen3.6-plus",
	"qwen/qwen3.7-max",
	"qwen/qwen3.8-flash",
	"z-ai/glm-4.5-air",
	"z-ai/glm-4.6v",
	"z-ai/glm-4.7",
	"z-ai/glm-5.3",
	"openai/gpt-oss-120b",
	"openai/gpt-5.4-pro",
	"stepfun/step-3.5-flash",
	"stepfun/step-3.7-flash",
	"x-ai/grok-build-0.1",
	"x-ai/grok-4.6",
	"moonshotai/kimi-k3",
	"nvidia/nemotron-3-super-120b-a12b",
	"minimax/minimax-m2.7",
	"mistralai/mistral-medium-3-5",
	"seed-2-0-mini-260428",
	"tencent/hy4-preview",
	"xiaomi/mimo-v2.5-pro",
	"xiaomi/mimo-v2.6-flash",
	"xiaomi/mimo-v2.6-pro-ultraspeed",
	// Bare upstream id form (catalogues without the `xiaomi/` vendor prefix).
	"mimo-v2.6-pro",
];

// Ids verified to expose NO separate reasoning field (or otherwise unusable).
const VERIFIED_NON_REASONING = [
	"openai/gpt-4o-mini",
	"qwen/qwen3-coder-next",
	"qwen3.5-omni-plus",
	"MiniMax-M3",
	"google/gemini-3.1-flash-image-preview",
	"google/gemini-3.1-flash-lite-image",
	"microsoft/mai-image-2.5",
	"mistralai/devstral-2512",
	"mistralai/voxtral-small-24b-2507",
	"sakana/fugu-ultra",
	"xiaomi/mimo-v2-flash",
];

describe("isChatModel", () => {
	it("keeps models that expose the openai chat endpoint", () => {
		assert.equal(isChatModel({ id: "x", supported_endpoint_types: ["openai"] }), true);
		assert.equal(isChatModel({ id: "x", supported_endpoint_types: ["openai", "video-generation"] }), true);
	});

	it("rejects non-chat endpoints and missing endpoint metadata", () => {
		assert.equal(isChatModel({ id: "x", supported_endpoint_types: ["video-generation", "video-fetch"] }), false);
		assert.equal(isChatModel({ id: "x", supported_endpoint_types: [] }), false);
		assert.equal(isChatModel({ id: "x" }), false);
	});
});

describe("isAnthropicOnlyModel", () => {
	it("matches ids served only via the Anthropic endpoint", () => {
		assert.equal(isAnthropicOnlyModel({ id: "anthropic/claude-opus-5.5", supported_endpoint_types: ["anthropic"] }), true);
		assert.equal(isAnthropicOnlyModel({ id: "anthropic/claude-fable-5.1", supported_endpoint_types: ["anthropic"] }), true);
	});

	it("rejects dual-endpoint, OpenAI-only and Anthropic-compatible ids", () => {
		// Dual-endpoint aliases keep the working OpenAI registration.
		assert.equal(
			isAnthropicOnlyModel({ id: "anthropic/claude-opus-5-huo", supported_endpoint_types: ["anthropic", "openai"] }),
			false,
		);
		assert.equal(isAnthropicOnlyModel({ id: "x", supported_endpoint_types: ["openai"] }), false);
		assert.equal(isAnthropicOnlyModel({ id: "x", supported_endpoint_types: ["openai-response"] }), false);
		assert.equal(isAnthropicOnlyModel({ id: "x", supported_endpoint_types: ["anthropic-compatible"] }), false);
		assert.equal(isAnthropicOnlyModel({ id: "x", supported_endpoint_types: ["anthropic", "openai-response"] }), false);
		assert.equal(isAnthropicOnlyModel({ id: "x" }), false);
	});
});

describe("isServableModel", () => {
	it("keeps OpenAI chat models and Anthropic-only models", () => {
		assert.equal(isServableModel({ id: "x", supported_endpoint_types: ["openai"] }), true);
		assert.equal(isServableModel({ id: "x", supported_endpoint_types: ["anthropic"] }), true);
	});

	it("still rejects unusable endpoints", () => {
		assert.equal(isServableModel({ id: "x", supported_endpoint_types: ["gemini"] }), false);
		assert.equal(isServableModel({ id: "x", supported_endpoint_types: ["anthropic-compatible"] }), false);
		assert.equal(isServableModel({ id: "x", supported_endpoint_types: ["image-generation"] }), false);
		assert.equal(isServableModel({ id: "x" }), false);
	});
});

describe("isAdaptiveThinkingModel", () => {
	it("matches adaptive-thinking Claude generations", () => {
		for (const id of [
			"anthropic/claude-opus-5.5",
			"anthropic/claude-opus-5",
			"anthropic/claude-opus-4.8",
			"anthropic/claude-opus-4.7-fast",
			"anthropic/claude-fable-5.1",
			"anthropic/claude-sonnet-5",
		]) {
			assert.equal(isAdaptiveThinkingModel(id), true, id);
		}
	});

	it("rejects older Claude and non-Claude ids", () => {
		assert.equal(isAdaptiveThinkingModel("anthropic/claude-opus-4.5"), false);
		assert.equal(isAdaptiveThinkingModel("anthropic/claude-sonnet-4"), false);
		assert.equal(isAdaptiveThinkingModel("openai/gpt-6-luna"), false);
		assert.equal(isAdaptiveThinkingModel("deepseek/deepseek-v4-pro"), false);
	});
});

describe("extractModels", () => {
	it("accepts the { data: [...] } envelope", () => {
		assert.deepEqual(extractModels({ data: [{ id: "a" }] }), [{ id: "a" }]);
	});

	it("accepts a bare array", () => {
		assert.deepEqual(extractModels([{ id: "a" }]), [{ id: "a" }]);
	});

	it("returns an empty list for unexpected payloads", () => {
		assert.deepEqual(extractModels(null), []);
		assert.deepEqual(extractModels({ data: "nope" }), []);
		assert.deepEqual(extractModels("nope"), []);
	});
});

describe("titleize", () => {
	it("splits vendor/id separators and capitalizes", () => {
		assert.equal(titleize("deepseek/deepseek-v4-pro"), "Deepseek Deepseek V4 Pro");
		assert.equal(titleize("MiniMax-M3"), "MiniMax M3");
	});
});

describe("isReasoningModel — verified positives", () => {
	for (const id of VERIFIED_REASONING) {
		it(`treats ${id} as reasoning`, () => {
			assert.equal(isReasoningModel(id), true);
		});
	}
});

describe("isReasoningModel — verified negatives", () => {
	for (const id of VERIFIED_NON_REASONING) {
		it(`treats ${id} as non-reasoning`, () => {
			assert.equal(isReasoningModel(id), false);
		});
	}
});

describe("reasoning overrides", () => {
	it("forces qwen3.5-omni-plus off despite matching the qwen3.5 heuristic", () => {
		// Sanity-check the premise: the heuristic alone would match.
		assert.ok(REASONING_HEURISTICS.some((p) => "qwen3.5-omni-plus".includes(p)));
		assert.equal(isReasoningModel("qwen3.5-omni-plus"), false);
	});

	it("forces MiniMax-M3 off (inline <think> only; no separate reasoning field)", () => {
		assert.equal(isReasoningModel("MiniMax-M3"), false);
	});

	it("keys every override by lower-cased id", () => {
		for (const key of Object.keys(REASONING_OVERRIDES)) {
			assert.equal(key, key.toLowerCase(), `override key "${key}" must be lower-case`);
		}
	});

	it("matches overrides case-insensitively", () => {
		assert.equal(isReasoningModel("MINIMAX-M3"), false);
		assert.equal(isReasoningModel("DeepSeek/DeepSeek-V4-Flash"), true);
	});
});

describe("supportsImages", () => {
	it("detects known vision families", () => {
		assert.equal(supportsImages("qwen/qwen3.5-omni-plus"), true);
		assert.equal(supportsImages("z-ai/glm-4.6v"), true);
		assert.equal(supportsImages("anthropic/claude-haiku-4-5"), true);
		// V4.1 Flash is natively multimodal despite the text-only catalogue tag.
		assert.equal(supportsImages("deepseek/deepseek-v4.1-flash"), true);
		assert.equal(supportsImages("xiaomi/mimo-v2.6-pro"), true);
	});

	it("defaults to text-only", () => {
		assert.equal(supportsImages("openai/gpt-oss-120b"), false);
		assert.ok(IMAGE_PATTERNS.length > 0);
	});

	it("picks up plain MiMo V2.5 (accepted an image live 2026-09-23)", () => {
		assert.equal(supportsImages("xiaomi/mimo-v2.5"), true);
	});

	it("excludes MiMo V2.5-Pro despite the broad V2.5 prefix", () => {
		// Live probe 2026-09-23: 404 "No endpoints found that support image
		// input" — same conclusion as pi's own Xiaomi catalog (text-only).
		assert.ok(IMAGE_EXCLUSIONS.includes("mimo-v2.5-pro"));
		assert.equal(supportsImages("xiaomi/mimo-v2.5-pro"), false);
		// The V2.6 siblings stay multimodal: "v2.5-pro" must not over-match.
		assert.equal(supportsImages("xiaomi/mimo-v2.6-pro"), true);
		assert.equal(supportsImages("xiaomi/mimo-v2.6-pro-ultraspeed"), true);
	});
});

describe("getContextWindow", () => {
	it("returns per-vendor defaults and a fallback", () => {
		assert.equal(getContextWindow("anthropic/claude-opus-5-huo"), 200_000);
		assert.equal(getContextWindow("qwen/qwen3.5-9b"), 1_000_000);
		// V4.1 Flash advertises 1M; other DeepSeek variants keep the 128k default.
		assert.equal(getContextWindow("deepseek/deepseek-v4.1-flash"), 1_000_000);
		assert.equal(getContextWindow("deepseek/deepseek-v4-pro"), 128_000);
		// Live-probed 2026-09-23: the gateway reports "maximum context length is
		// 1048576 tokens" for mimo-v2.6 ids (the 128k default was the bug).
		assert.equal(getContextWindow("xiaomi/mimo-v2.6-pro"), 1_048_576);
		assert.equal(getContextWindow("xiaomi/mimo-v2.6-flash"), 1_048_576);
		assert.equal(getContextWindow("xiaomi/mimo-v2.5-pro"), 1_048_576);
		assert.equal(getContextWindow("totally/unknown-model"), DEFAULT_CONTEXT_WINDOW);
	});
});

describe("getMaxTokens", () => {
	it("returns verified caps and a safe fallback", () => {
		assert.equal(getMaxTokens("deepseek/deepseek-v4.1-flash"), 393_216);
		assert.equal(getMaxTokens("deepseek/deepseek-v4-flash-vision-exp"), 393_216);
		assert.equal(getMaxTokens("openai/gpt-oss-120b"), DEFAULT_MAX_OUTPUT_TOKENS);
		assert.equal(getMaxTokens("xiaomi/mimo-v2.6-pro"), 131_072);
		assert.equal(getMaxTokens("xiaomi/mimo-v2.5"), 131_072);
	});
});

describe("getThinkingLevelMap", () => {
	it("exposes the full effort enum for DeepSeek V4.1 Flash", () => {
		const map = getThinkingLevelMap("deepseek/deepseek-v4.1-flash");
		assert.deepEqual(map, {
			off: "none",
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
	});

	it("exposes low..max (no off) for other DeepSeek V4 variants", () => {
		const map = getThinkingLevelMap("deepseek/deepseek-v4-pro");
		assert.deepEqual(map, { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" });
	});

	it("keeps GLM-5.3 always-on (no off value)", () => {
		const map = getThinkingLevelMap("z-ai/glm-5.3");
		assert.equal(map?.off, null);
		assert.equal(map?.low, "low");
		assert.equal(map?.max, "max");
	});

	it("gives Claude the adaptive low..max range", () => {
		const map = getThinkingLevelMap("claude-haiku-4-5");
		assert.equal(map?.low, "low");
		assert.equal(map?.max, "max");
	});

	it("returns undefined for families with no explicit map", () => {
		assert.equal(getThinkingLevelMap("qwen/qwen3.5-9b"), undefined);
	});

	it("gives MiMo V2.5/V2.6 no map so the full effort enum passes through", () => {
		// Live-verified 2026-09-23: the upstream accepts none..max and the value
		// is a no-op, so — like pi's built-in Xiaomi catalog — no map is exposed.
		assert.equal(getThinkingLevelMap("xiaomi/mimo-v2.6-pro"), undefined);
		assert.equal(getThinkingLevelMap("xiaomi/mimo-v2.5"), undefined);
	});
});

describe("toPiModel", () => {
	it("wires the reasoning flag, image support and endpoints", () => {
		const reasoning = toPiModel({
			id: "deepseek/deepseek-v4.1-flash",
			supported_endpoint_types: ["openai"],
		});
		assert.equal(reasoning.reasoning, true);
		assert.equal(reasoning.api, "openai-completions");
		// V4.1 Flash is multimodal despite the text-only catalogue tag.
		assert.deepEqual(reasoning.input, ["text", "image"]);
		assert.equal(reasoning.contextWindow, 1_000_000);
		assert.equal(reasoning.maxTokens, 393_216);
		assert.equal(reasoning.compat.maxTokensField, "max_tokens");
		assert.ok(reasoning.name.includes("TokenRouter"));
	});

	it("sends max_completion_tokens for OpenAI-family models", () => {
		const model = toPiModel({ id: "openai/gpt-6-luna", supported_endpoint_types: ["openai"] });
		assert.ok("maxTokensField" in model.compat);
		assert.equal(model.compat.maxTokensField, "max_completion_tokens");
	});

	it("exposes the full openai effort range including max for gpt-5.2+/gpt-6", () => {
		const map = getThinkingLevelMap("openai/gpt-6-luna");
		assert.equal(map?.off, "none");
		assert.equal(map?.minimal, null);
		assert.equal(map?.high, "high");
		assert.equal(map?.xhigh, "xhigh");
		assert.equal(map?.max, "max");
		// Older families keep the conservative caps.
		assert.equal(getThinkingLevelMap("openai/gpt-5.1")?.max, null);
		assert.equal(getThinkingLevelMap("openai/o3")?.max, null);
	});

	it("registers native OpenAI reasoning models on the Responses API", () => {
		// Their chat-completions endpoint rejects tools + reasoning_effort.
		assert.equal(toPiModel({ id: "openai/gpt-6-luna", supported_endpoint_types: ["openai"] }).api, "openai-responses");
		assert.equal(toPiModel({ id: "openai/gpt-5.6-sol", supported_endpoint_types: ["openai"] }).api, "openai-responses");
		assert.equal(toPiModel({ id: "openai/o3", supported_endpoint_types: ["openai"] }).api, "openai-responses");
	});

	it("keeps third-party-upstream and non-OpenAI models on chat completions", () => {
		// gpt-oss is served via AkashML, which accepts tools + reasoning_effort.
		assert.equal(toPiModel({ id: "openai/gpt-oss-120b", supported_endpoint_types: ["openai"] }).api, "openai-completions");
		assert.equal(toPiModel({ id: "z-ai/glm-5.3", supported_endpoint_types: ["openai"] }).api, "openai-completions");
		assert.equal(toPiModel({ id: "openai/gpt-4o-mini", supported_endpoint_types: ["openai"] }).api, "openai-completions");
	});

	it("keeps legacy max_tokens for non-OpenAI vendors", () => {
		const glm = toPiModel({ id: "z-ai/glm-5.3", supported_endpoint_types: ["openai"] });
		assert.ok("maxTokensField" in glm.compat);
		assert.equal(glm.compat.maxTokensField, "max_tokens");
	});

	it("registers Anthropic-only Claude on the native Anthropic API with adaptive thinking", () => {
		// Regression test: pi used to send these OpenAI reasoning_effort, which
		// TokenRouter translated to thinking.enabled — rejected with 400
		// '"thinking.enabled" is not supported for this model' (live 2026-09-23).
		const model = toPiModel({ id: "anthropic/claude-opus-5.5", supported_endpoint_types: ["anthropic"] });
		assert.equal(model.api, "anthropic-messages");
		assert.equal(model.baseUrl, TOKENROUTER_ANTHROPIC_BASE_URL);
		assert.equal(model.reasoning, true);
		assert.equal(model.compat.forceAdaptiveThinking, true);
		assert.equal(model.compat.supportsTemperature, false);
		assert.equal(model.thinkingLevelMap?.max, "max");
		assert.ok(model.name.includes("TokenRouter"));
	});

	it("keeps dual-endpoint Claude aliases on the OpenAI API", () => {
		const model = toPiModel({ id: "anthropic/claude-opus-5-huo", supported_endpoint_types: ["anthropic", "openai"] });
		assert.equal(model.api, "openai-completions");
		assert.equal("baseUrl" in model ? model.baseUrl : undefined, undefined);
	});

	it("wires a non-adaptive Anthropic-only id without forceAdaptiveThinking", () => {
		const model = toPiModel({ id: "anthropic/claude-sonnet-4", supported_endpoint_types: ["anthropic"] });
		assert.equal(model.api, "anthropic-messages");
		assert.equal(model.compat.forceAdaptiveThinking, undefined);
	});

	it("wires MiMo V2.6 reasoning and Xiaomi-compatible thinking replay metadata", () => {
		const mimo = toPiModel({ id: "xiaomi/mimo-v2.6-pro", supported_endpoint_types: ["openai"] });
		assert.equal(mimo.reasoning, true);
		assert.deepEqual(mimo.input, ["text", "image"]);
		assert.equal(mimo.contextWindow, 1_048_576);
		assert.equal(mimo.maxTokens, 131_072);
		assert.ok("thinkingFormat" in mimo.compat);
		assert.equal(mimo.compat.thinkingFormat, "deepseek");
		assert.ok("requiresReasoningContentOnAssistantMessages" in mimo.compat);
		assert.equal(mimo.compat.requiresReasoningContentOnAssistantMessages, true);
		// No thinkingLevelMap: effort levels pass through as-is (see above).
		assert.equal(mimo.thinkingLevelMap, undefined);
	});

	it("marks a vision reasoning model as both", () => {
		// NB: the live catalogue id is bare (no `qwen/` prefix).
		const model = toPiModel({ id: "qwen3.5-omni-plus", supported_endpoint_types: ["openai"] });
		assert.deepEqual(model.input, ["text", "image"]);
		// omni-plus is inline-<think> only, so it is deliberately not reasoning.
		assert.equal(model.reasoning, false);
	});

	it("marks a multimodal chat model without reasoning", () => {
		const model = toPiModel({ id: "openai/gpt-4o-mini", supported_endpoint_types: ["openai"] });
		assert.equal(model.reasoning, false);
		assert.deepEqual(model.input, ["text", "image"]);
		assert.equal(model.thinkingLevelMap, undefined);
	});

	it("hides the rejected high effort for Qwen3.8-Max and requests a thinking budget", () => {
		const model = toPiModel({ id: "qwen/qwen3.8-max", supported_endpoint_types: ["openai", "openai-response"] });
		assert.deepEqual(model.thinkingLevelMap, { off: null, minimal: null, low: "low", medium: "medium", high: null, xhigh: "xhigh", max: null });
		assert.equal((model.compat as { supportsThinkingTokenBudget?: boolean }).supportsThinkingTokenBudget, true);
	});

	it("requests a thinking budget for Kimi K3 only, not newer siblings", () => {
		assert.equal(needsThinkingTokenBudget("moonshotai/kimi-k3"), true);
		assert.equal(needsThinkingTokenBudget("moonshotai/kimi-k3.1-pro"), false);
		const other = toPiModel({ id: "z-ai/glm-5.3", supported_endpoint_types: ["openai"] });
		assert.equal("supportsThinkingTokenBudget" in other.compat, false);
		assert.equal(getThinkingLevelMap("qwen/qwen3.8-flash"), undefined);
	});

	it("treats GLM-5.3 Flash as image-capable despite its Text tag", () => {
		assert.equal(supportsImages("z-ai/glm-5.3-flash"), true);
		assert.equal(supportsImages("z-ai/glm-5.3"), false);
	});

	it("marks a text-only, non-multimodal chat model as text-only", () => {
		const model = toPiModel({ id: "openai/gpt-oss-120b", supported_endpoint_types: ["openai"] });
		assert.equal(model.reasoning, true);
		assert.deepEqual(model.input, ["text"]);
	});
});

// Real cache files under a temp HOME; only HTTP is mocked.
describe("tokenrouter provider refresh", () => {
	const model = { id: "deepseek/deepseek-v4.1-flash", supported_endpoint_types: ["openai"] };

	for (const status of [401, 403, 500]) {
		it(`HTTP ${status} on refresh ${status === 500 ? "keeps" : "withdraws"} the cached catalog and warns`, async () => {
			const dir = await mkdtemp(join(tmpdir(), "tokenrouter-test-"));
			const env = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, TOKENROUTER_API_KEY: process.env.TOKENROUTER_API_KEY };
			const originalFetch = globalThis.fetch;
			const originalWarn = console.warn;
			const warnings: string[] = [];
			let registered: string[] = [];
			const pi = {
				registerProvider: (name: string) => { registered.push(name); },
				unregisterProvider: (name: string) => { registered = registered.filter((n) => n !== name); },
			};
			Object.assign(process.env, { HOME: dir, PI_CODING_AGENT_DIR: dir, TOKENROUTER_API_KEY: "test-key" });
			console.warn = (message) => warnings.push(String(message));
			globalThis.fetch = async () => new Response("rejected", { status });
			try {
				await mkdir(join(dir, ".cache"), { recursive: true });
				await writeFile(join(dir, ".cache", "tokenrouter-models.json"), JSON.stringify([model]));
				const { refresh } = await tokenrouterProvider(pi as any);
				await refresh;
				if (status === 500) {
					assert.deepEqual(registered, ["tokenrouter"]);
					assert.match(warnings.at(-1) ?? "", /Catalog refresh failed \(HTTP 500\); keeping cached models/);
				} else {
					assert.deepEqual(registered, []);
					assert.match(warnings.at(-1) ?? "", /Authentication failed/);
				}
			} finally {
				globalThis.fetch = originalFetch;
				console.warn = originalWarn;
				for (const [key, value] of Object.entries(env)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
				await rm(dir, { recursive: true, force: true });
			}
		});
	}

	async function withAgentDir(run: (dir: string, warnings: string[], registered: string[]) => Promise<void>, fetchImpl: typeof fetch) {
		const dir = await mkdtemp(join(tmpdir(), "tokenrouter-test-"));
		const env = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, TOKENROUTER_API_KEY: process.env.TOKENROUTER_API_KEY };
		const originalFetch = globalThis.fetch;
		const originalWarn = console.warn;
		const warnings: string[] = [];
		const registered: string[] = [];
		Object.assign(process.env, { HOME: dir, PI_CODING_AGENT_DIR: dir });
		delete process.env.TOKENROUTER_API_KEY;
		console.warn = (message) => warnings.push(String(message));
		globalThis.fetch = fetchImpl;
		try {
			await run(dir, warnings, registered);
		} finally {
			globalThis.fetch = originalFetch;
			console.warn = originalWarn;
			for (const [key, value] of Object.entries(env)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await rm(dir, { recursive: true, force: true });
		}
	}

	it("registers zero models and warns once when offline with no cache (no curated fallback)", async () => {
		await withAgentDir(async (_dir, warnings, registered) => {
			process.env.TOKENROUTER_API_KEY = "test-key";
			const pi = { registerProvider: (name: string) => registered.push(name), unregisterProvider: () => {} };
			const { refresh } = await tokenrouterProvider(pi as any);
			await refresh;
			assert.deepEqual(registered, []);
			assert.equal(warnings.length, 1);
			assert.match(warnings[0], /no cache is available/);
		}, async () => { throw new TypeError("fetch failed"); });
	});

	it("reads the key from auth.json under PI_CODING_AGENT_DIR and registers exactly one provider", async () => {
		let seenAuth = "";
		await withAgentDir(async (dir, _warnings, registered) => {
			await writeFile(join(dir, "auth.json"), JSON.stringify({ tokenrouter: { type: "api_key", key: "dir-key" } }));
			const pi = { registerProvider: (name: string) => registered.push(name), unregisterProvider: () => {} };
			const { refresh } = await tokenrouterProvider(pi as any);
			await refresh;
			assert.deepEqual(registered, ["tokenrouter"]);
			assert.equal(seenAuth, "Bearer dir-key");
		}, async (_url, init) => {
			seenAuth = new Headers(init?.headers).get("authorization") ?? "";
			return new Response(JSON.stringify({ data: [model] }), { status: 200 });
		});
	});

	for (const [label, envValue, authDir] of [
		["expands ~ in PI_CODING_AGENT_DIR", "~/custom-agent", ["custom-agent"]],
		["treats an empty PI_CODING_AGENT_DIR as the default agent dir", "", [".pi", "agent"]],
	] as const) {
		it(label, { skip: process.platform === "win32" ? "homedir() ignores HOME on Windows" : false }, async () => {
			let seenAuth = "";
			await withAgentDir(async (dir, _warnings, registered) => {
				process.env.PI_CODING_AGENT_DIR = envValue;
				await mkdir(join(dir, ...authDir), { recursive: true });
				await writeFile(join(dir, ...authDir, "auth.json"), JSON.stringify({ tokenrouter: "resolved-key" }));
				const pi = { registerProvider: (name: string) => registered.push(name), unregisterProvider: () => {} };
				const { refresh } = await tokenrouterProvider(pi as any);
				await refresh;
				assert.deepEqual(registered, ["tokenrouter"]);
				assert.equal(seenAuth, "Bearer resolved-key");
			}, async (_url, init) => {
				seenAuth = new Headers(init?.headers).get("authorization") ?? "";
				return new Response(JSON.stringify({ data: [model] }), { status: 200 });
			});
		});
	}
});

describe("TokenRouter pool credentials", () => {
	const poolModel = { id: "deepseek/deepseek-v4.1-flash", supported_endpoint_types: ["openai"] };

	it("reads catalog keys from the pool wrapper, registers its pick command, and re-runs it on refresh", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tokenrouter-pool-test-"));
		const poolDir = join(dir, "tokenrouter-pool");
		const script = join(poolDir, "tokenrouter-pool");
		const env = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, TOKENROUTER_API_KEY: process.env.TOKENROUTER_API_KEY };
		const originalFetch = globalThis.fetch;
		const originalWarn = console.warn;
		const warnings: string[] = [];
		let registrations: Array<{ name: string; config: any }> = [];
		const authHeaders: string[] = [];
		const pi = {
			registerProvider: (name: string, config: unknown) => registrations.push({ name, config }),
			unregisterProvider: (name: string) => { registrations = registrations.filter((entry) => entry.name !== name); },
		};
		Object.assign(process.env, { HOME: dir, PI_CODING_AGENT_DIR: dir });
		delete process.env.TOKENROUTER_API_KEY;
		console.warn = (message) => warnings.push(String(message));
		try {
			await mkdir(poolDir, { recursive: true });
			await writeFile(script, "#!/usr/bin/env bash\nprintf '%s\\n' 'pool-key-one'\n");
			globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
				authHeaders.push(new Headers(init?.headers).get("authorization") ?? "");
				return new Response(JSON.stringify({ data: [poolModel] }), { status: 200 });
			}) as typeof fetch;

			await tokenrouterProvider(pi as any);
			assert.deepEqual(authHeaders, ["Bearer pool-key-one"]);
			assert.equal(registrations.length, 1);
			const config = registrations[0]!.config;
			assert.equal(config.apiKey, poolCommand(script));
			assert.match(config.apiKey, /^!(?:bash|"[A-Za-z]:\/[^"\n]+\/Git\/bin\/bash\.exe") "/);
			assert.deepEqual(config.models.map((entry: any) => entry.id), [poolModel.id]);
			assert.deepEqual(warnings, []);

			await writeFile(script, "#!/usr/bin/env bash\nprintf '%s\\n' 'pool-key-two'\n");
			const second = await tokenrouterProvider(pi as any);
			await second.refresh;
			assert.deepEqual(authHeaders, ["Bearer pool-key-one", "Bearer pool-key-two"]);
			assert.deepEqual(registrations.at(-1)!.config.models.map((entry: any) => entry.id), [poolModel.id]);
			assert.deepEqual(warnings, []);
		} finally {
			globalThis.fetch = originalFetch;
			console.warn = originalWarn;
			for (const [key, value] of Object.entries(env)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("skips discovery and warns when the pool wrapper produces no usable key", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tokenrouter-pool-empty-test-"));
		const poolDir = join(dir, "tokenrouter-pool");
		const script = join(poolDir, "tokenrouter-pool");
		const env = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, TOKENROUTER_API_KEY: process.env.TOKENROUTER_API_KEY };
		const originalFetch = globalThis.fetch;
		const originalWarn = console.warn;
		const warnings: string[] = [];
		const registered: string[] = [];
		const pi = { registerProvider: (name: string) => registered.push(name), unregisterProvider: () => {} };
		let calls = 0;
		Object.assign(process.env, { HOME: dir, PI_CODING_AGENT_DIR: dir });
		delete process.env.TOKENROUTER_API_KEY;
		console.warn = (message) => warnings.push(String(message));
		try {
			await mkdir(poolDir, { recursive: true });
			await writeFile(script, "#!/usr/bin/env bash\nexit 1\n");
			globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ data: [poolModel] })); }) as typeof fetch;
			await tokenrouterProvider(pi as any);
			assert.equal(calls, 0);
			assert.deepEqual(registered, []);
			assert.match(warnings.at(-1) ?? "", /pool has no usable key/);
		} finally {
			globalThis.fetch = originalFetch;
			console.warn = originalWarn;
			for (const [key, value] of Object.entries(env)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("prefers stored auth over the pool wrapper and environment", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tokenrouter-pool-auth-test-"));
		const poolDir = join(dir, "tokenrouter-pool");
		const script = join(poolDir, "tokenrouter-pool");
		const env = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, TOKENROUTER_API_KEY: process.env.TOKENROUTER_API_KEY };
		const originalFetch = globalThis.fetch;
		const originalWarn = console.warn;
		let seenAuth = "";
		const registered: string[] = [];
		const pi = { registerProvider: (name: string) => registered.push(name), unregisterProvider: () => {} };
		Object.assign(process.env, { HOME: dir, PI_CODING_AGENT_DIR: dir, TOKENROUTER_API_KEY: "env-key" });
		console.warn = () => {};
		try {
			await mkdir(poolDir, { recursive: true });
			await writeFile(script, "#!/usr/bin/env bash\nprintf '%s\\n' 'pool-key'\n");
			await writeFile(join(dir, "auth.json"), JSON.stringify({ tokenrouter: { type: "api_key", key: "stored-key" } }));
			globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
				seenAuth = new Headers(init?.headers).get("authorization") ?? "";
				return new Response(JSON.stringify({ data: [poolModel] }), { status: 200 });
			}) as typeof fetch;
			await tokenrouterProvider(pi as any);
			assert.deepEqual(registered, ["tokenrouter"]);
			assert.equal(seenAuth, "Bearer stored-key");
		} finally {
			globalThis.fetch = originalFetch;
			console.warn = originalWarn;
			for (const [key, value] of Object.entries(env)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			await rm(dir, { recursive: true, force: true });
		}
	});
});

