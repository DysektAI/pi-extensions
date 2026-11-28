import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function resumeTelemetry(pi: ExtensionAPI) {
  if (process.env.PI_RESUME_TELEMETRY !== "1") return;

  pi.on("session_start", (event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    // Pi also emits startup when the CLI opens an existing session file.
    if (!file || (event.reason === "startup" && existsSync(file))) return;

    // Pi copies custom entries on fork. Bind each observation to its source session.
    const session_key = createHash("sha256")
      .update("ai-agent-kit:pi-lifecycle:v1\0")
      .update(ctx.sessionManager.getSessionId())
      .digest("hex");
    pi.appendEntry("ai-agent-kit:pi-lifecycle", { version: 1, session_key, reason: event.reason });
  });
}
