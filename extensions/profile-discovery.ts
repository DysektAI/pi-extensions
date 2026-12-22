import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { discovery } from './profile-discovery/provider.ts';

export default async function (pi: ExtensionAPI) {
	let profiles;
	try {
		profiles = JSON.parse(readFileSync(join(getAgentDir(), 'models.json'), 'utf8').replace(/^\uFEFF/, '')).providers;
	} catch { return; }
	const ids: string[] = [];
	await Promise.all(Object.keys(profiles ?? {}).map(async id => {
		const provider = discovery(id, profiles[id], id === 'azure' ? builtinProviders().find(provider => provider.id === 'azure') : undefined);
		if (!provider) return;
		if (['nodecode', 'zenllm', 'orcarouter'].includes(id)) {
			// CLI catalog probes may not start a session. These feeds are public.
			await provider.refreshModels?.({ allowNetwork: true, signal: AbortSignal.timeout(4500),
				async publish({ update }) { update?.(); return true; },
			}).catch(() => undefined);
		}
		ids.push(id);
		pi.registerProvider(provider);
	}));
	pi.on('session_start', async (_, ctx) => {
		if (ids.length) await ctx.modelRegistry.refresh({ providers: ids });
	});
}
