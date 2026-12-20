import { createProvider, type Api, type Model, type Provider } from '@earendil-works/pi-ai';
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';

function catalogCost(pricing?: Record<string, unknown>) {
	const micro = pricing?.per_mtok_units === 'micro-usd';
	const rate = (name: string) => {
		const value = pricing?.[name + (micro ? '_per_mtok' : '_per_million')];
		return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value / (micro ? 1e6 : 1) : 0;
	};
	return { input: rate('input'), output: rate('output'), cacheRead: rate('cached_input'), cacheWrite: rate('cache_write') };
}

function tokens(value: unknown, fallback: number) {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

// A native provider sits below models.json, so explicit models and routing win.
export function discovery(id: string, profile: { baseUrl?: string; api?: string; modelOverrides?: Record<string, Partial<Model<Api>>> }, base?: Provider): Provider | undefined {
	if (!profile?.baseUrl || !URL.canParse(profile.baseUrl)) return;
	const url = new URL(profile.baseUrl);
	if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return;
	const path = url.pathname.replace(/\/$/, '');
	const google = id === 'google-aistudio' && url.hostname === 'generativelanguage.googleapis.com' && /^\/v1(beta)?$/.test(path);
	const dash = id === 'dashscope' && /^dashscope(-intl|-us)?\.aliyuncs\.com$/.test(url.hostname) && path === '/compatible-mode/v1';
	const modal = /^modal(?:-|$)/.test(id) && (url.hostname.endsWith('.modal.run') || url.hostname.endsWith('.modal.direct')) && path === '/v1';
	const azure = id === 'azure' && !!base && /\.(openai|services\.ai)\.azure\.com$/.test(url.hostname) && path === '/openai/v1';
	const router = path === '/v1' && ((id === 'zenllm' && url.hostname === 'api.zenllm.org') ||
		(id === 'nodecode' && url.hostname === 'api.nodecode.ai') || (id === 'orcarouter' && url.hostname === 'api.orcarouter.ai'));
	if (!google && !dash && !modal && !azure && !router) return;
	const api = google ? 'google-generative-ai' : azure ? 'azure-openai-responses' : 'openai-completions';
	if (profile.api !== api && !(azure && !profile.api)) return;
	const baseUrl = url.origin + path;
	// Some authenticated endpoints cannot be probed until Pi resolves the key.
	// Complete metadata may bootstrap those routes, never augment a live result.
	const fallback: Model<Api>[] = [];
	if (google || dash || modal) for (const [modelId, m] of Object.entries(profile.modelOverrides ?? {})) {
		if (!m.name || !m.cost || !m.contextWindow || !m.maxTokens || !m.input || typeof m.reasoning !== 'boolean') continue;
		fallback.push({ id: modelId, provider: id, baseUrl, api, name: m.name, input: m.input,
			reasoning: m.reasoning, cost: m.cost, contextWindow: m.contextWindow, maxTokens: m.maxTokens });
	}
	let live: Model<Api>[] = [];
	let rejected = false;
	const available = () => live.length || rejected ? live : fallback;
	const transport = base ?? createProvider<Api>({ id, name: id, auth: {}, models: [], api: google ? googleGenerativeAIApi() : openAICompletionsApi() });
	return {
		...transport, baseUrl,
		getModels: () => [...(base?.getModels() ?? []), ...available()],
		getAllModels: () => [...(base?.getAllModels?.() ?? base?.getModels() ?? []), ...available()],
		async refreshModels(ctx) {
			const stored = ctx.stored as { models?: Model<Api>[] } | undefined;
			if (!live.length && Array.isArray(stored?.models)) {
				const cached = stored.models.filter(m => m?.provider === id && m.api === api && m.baseUrl === baseUrl && typeof m.id === 'string');
				if (cached.length) await ctx.publish({ update: () => { live = cached; } });
			}
			if (!ctx.allowNetwork) return;
			const key = ctx.credential?.type === 'api_key' ? ctx.credential.key : undefined;
			if (!key && !router) return;
			if (ctx.baseUrl && ctx.baseUrl.replace(/\/$/, '') !== baseUrl) return;
			const headers = new Headers();
			if (key) headers.set(google ? 'x-goog-api-key' : azure ? 'api-key' : 'Authorization', google || azure ? key : `Bearer ${key}`);
			// Azure's /models is a foundation catalog, not a list of deployment names.
			const endpoint = new URL(azure ? '/openai/deployments' : `${path}/models`, url);
			if (azure) endpoint.searchParams.set('api-version', '2023-03-15-preview');
			const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(8000)]);
			const found = new Map<string, Model<Api>>();
			const existing = new Set(base?.getModels().map(m => m.id));
			for (let page = 0; page < 20; page++) {
				const response = await fetch(endpoint, { headers, signal, redirect: 'error' });
				if (response.status === 401 || response.status === 403) {
					await ctx.publish({ persist: { models: [] }, update: () => { rejected = true; live = []; } });
					return;
				}
				if (!response.ok) return;
				const body = await response.json();
				const rows = google ? body?.models : body?.data;
				if (!Array.isArray(rows)) return;
				for (const row of rows) {
					if (google && (!Array.isArray(row?.supportedGenerationMethods) || !row.supportedGenerationMethods.includes('generateContent'))) continue;
					const model = google && typeof row?.name === 'string' ? row.name.replace(/^models\//, '') : row?.id;
					if (typeof model !== 'string' || !/^[\w][\w.:/-]{0,199}$/.test(model) || model.includes('..') || existing.has(model)) continue;
					if (/embed|rerank|tts|transcrib|moderation|image-gen|native-audio/i.test(model)) continue;
					if (id === 'nodecode' && (row.kind !== 'chat' || /classifier/i.test(row.name ?? '') || /^nodecode-decide-/.test(model))) continue;
					if (id === 'zenllm' && !row.architecture?.output_modalities?.includes('text')) continue;
					if (id === 'orcarouter' && !row.supported_endpoint_types?.includes('openai')) continue;
					if (azure && (typeof row.model !== 'string' || row.status !== 'succeeded')) continue;
					const contextWindow = tokens(row.inputTokenLimit ?? row.context_length, 8192);
					found.set(model, { id: model, name: typeof row.displayName === 'string' ? row.displayName : model,
						provider: id, api, baseUrl, reasoning: row.thinking === true || row.supported_features?.includes('reasoning') === true,
						input: row.architecture?.input_modalities?.includes('image') ? ['text', 'image'] : ['text'],
						cost: catalogCost(row.pricing), contextWindow,
						maxTokens: Math.min(contextWindow, tokens(row.outputTokenLimit ?? row.max_output_tokens, 4096)) });
				}
				if (google && typeof body.nextPageToken === 'string' && body.nextPageToken) {
					endpoint.searchParams.set('pageToken', body.nextPageToken);
					continue;
				}
				if (found.size && !signal.aborted) await ctx.publish({ persist: { models: [...found.values()] }, update: () => { live = [...found.values()]; } });
				return;
			}
		},
	};
}
