import test from 'node:test';
import assert from 'node:assert/strict';
import { azureProvider } from '@earendil-works/pi-ai/providers/azure';
import type { RefreshModelsContext } from '@earendil-works/pi-ai';
import { discovery } from './provider.ts';

const ctx: RefreshModelsContext = {
	allowNetwork: true, signal: new AbortController().signal, credential: { type: 'api_key', key: 'fixture' },
	async publish({ update }) { update?.(); return true; },
};
for (const [id, baseUrl, api] of [
	['google-aistudio', 'https://generativelanguage.googleapis.com/v1beta', 'google-generative-ai'],
	['dashscope', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'openai-completions'],
	['nodecode', 'https://api.nodecode.ai/v1', 'openai-completions'],
	['orcarouter', 'https://api.orcarouter.ai/v1', 'openai-completions'],
	['zenllm', 'https://api.zenllm.org/v1', 'openai-completions'],
	['modal-direct', 'https://example.us-west.modal.direct/v1', 'openai-completions'],
	['modal-test', 'https://example--app.modal.run/v1', 'openai-completions'],
	['azure', 'https://example.openai.azure.com/openai/v1', 'azure-openai-responses'],
] as const) {
	test(id, async t => {
		const base = id === 'azure' ? azureProvider() : undefined;
		const provider = discovery(id, { baseUrl, api }, base)!;
		assert.equal(discovery(id, { baseUrl: 'https://example.org/v1', api }, base), undefined);
		let calls = 0;
		t.mock.method(globalThis, 'fetch', (url: URL, opts: RequestInit) => {
			calls++;
			assert.equal(url.origin, new URL(baseUrl).origin);
			assert.equal(opts.redirect, 'error');
			const headers = new Headers(opts.headers);
			if (id === 'google-aistudio') {
				assert.equal(headers.get('x-goog-api-key'), 'fixture');
				if (!url.searchParams.has('pageToken')) return Response.json({ models: [{ name: 'skip' }], nextPageToken: 'next' });
				return Response.json({ models: [{ name: 'models/fixture', supportedGenerationMethods: ['generateContent'] }] });
			}
			if (id === 'azure') {
				assert.equal(headers.get('api-key'), 'fixture');
				assert.equal(url.pathname, '/openai/deployments');
			} else assert.equal(headers.get('Authorization'), 'Bearer fixture');
			return Response.json({ data: [{ id: 'fixture', model: 'underlying', status: 'succeeded', kind: 'chat', supported_endpoint_types: ['openai'], architecture: { output_modalities: ['text'] } }, { id: 'embedding' },
				...(id === 'nodecode' ? [{ id: 'nodecode-decide-v1', kind: 'chat' }] : [])] });
		});
		await provider.refreshModels!({ ...ctx, allowNetwork: false });
		assert.equal(calls, 0);
		await provider.refreshModels!(ctx);
		assert.equal(calls, id === 'google-aistudio' ? 2 : 1);
		assert.deepEqual(provider.getModels().slice(base?.getModels().length ?? 0).map(m => [m.id, m.baseUrl, m.api]), [['fixture', baseUrl, api]]);
	});
}
