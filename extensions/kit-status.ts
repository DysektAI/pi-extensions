/**
 * kit-status.ts
 *
 * Shows the ai-agent-kit sync status at session start, at near-zero token
 * cost. Runs `<python> <repo>/shared/scripts/kit_status.py --notice`, which
 * prints one line per drift issue — or nothing when the install is in sync or
 * its status is unknown — then surfaces any output as a Pi notification. The
 * notice is UI-only; nothing is injected into the model context.
 *
 * Repo discovery lives in _shared/kit-repo.ts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PYTHON_CANDIDATES, resolveKitScript } from "./_shared/kit-repo.ts";
import { runKitStatusScript } from "./kit-status/runner.ts";

async function runKitStatus(): Promise<string> {
	const script = resolveKitScript("kit_status.py");
	if (!script) return "";
	return runKitStatusScript(script, PYTHON_CANDIDATES);
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (event, ctx) => {
		if (event.reason !== "startup" && event.reason !== "resume") return;
		// Headless sessions must not consume the one-time pending notice.
		if (!ctx.hasUI) return;
		const notice = await runKitStatus();
		if (notice) ctx.ui.notify(notice, "warning");
	});
}
