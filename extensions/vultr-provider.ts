import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { vultrProvider } from "./vultr/provider.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
	await vultrProvider(pi, getAgentDir());
}
