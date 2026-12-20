import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverFreeModels } from '../freemodel-provider.ts';

test('FreeModel merges only matching routes and preserves fallback', async () => {
	const fallback = await discoverFreeModels('test', async () => { throw Error('offline'); });
	const models = await discoverFreeModels('test', async () => Response.json({data: [null, ...['gpt-new', 'claude-new', 'gpt-image', 'gpt-new'].map(id => ({id}))]}));
	assert.ok(fallback.length > 0);
	assert.equal(models.length, 2);
	assert.equal(models.find(m => m.id === 'claude-new')?.api, 'anthropic-messages');
	assert.equal(models.find(m => m.id === 'gpt-new')?.api, 'openai-completions');
});
