import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { getConfigSetting } from "../../extensions/_shared/config-settings.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerProvider("exit-regression", {
    baseUrl: "https://example.invalid",
    apiKey: "synthetic-test-key",
    api: "openai-completions",
    models: [{ id: "local", name: "Local fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 128 }],
    streamSimple(model) {
      if (!getConfigSetting("recaps")) throw new Error("Full extension package (recaps) was not loaded");
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant", content: [{ type: "text", text: "PRINT_MODE_EXIT_OK" }],
        api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
        timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
          totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    },
  });
}
