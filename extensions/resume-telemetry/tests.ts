import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type SessionStartEvent } from "@earendil-works/pi-coding-agent";
import resumeTelemetry from "./index.ts";

function setup(manager: SessionManager, enabled: string | undefined) {
  const previous = process.env.PI_RESUME_TELEMETRY;
  if (enabled === undefined) delete process.env.PI_RESUME_TELEMETRY;
  else process.env.PI_RESUME_TELEMETRY = enabled;
  let handler: ((event: SessionStartEvent, ctx: Pick<ExtensionContext, "sessionManager">) => void) | undefined;
  const api = {
    on(event: string, callback: typeof handler) {
      assert.equal(event, "session_start");
      handler = callback;
    },
    appendEntry(customType: string, data: unknown) {
      manager.appendCustomEntry(customType, data);
    },
  };
  try {
    resumeTelemetry(api as unknown as ExtensionAPI);
  } finally {
    if (previous === undefined) delete process.env.PI_RESUME_TELEMETRY;
    else process.env.PI_RESUME_TELEMETRY = previous;
  }
  return {
    registered: handler !== undefined,
    start(reason: SessionStartEvent["reason"]) {
      handler?.({ type: "session_start", reason }, { sessionManager: manager });
    },
  };
}

test("resume telemetry is disabled by default, requires explicit 1, and skips ephemeral sessions", () => {
  const manager = SessionManager.inMemory();
  assert.equal(setup(manager, undefined).registered, false);
  assert.equal(setup(manager, "true").registered, false);
  const enabled = setup(manager, "1");
  assert.equal(enabled.registered, true);
  enabled.start("resume");
  assert.deepEqual(manager.getEntries(), []);
});

test("persisted lifecycle records are opaque, stay out of context, and retain their origin when forked", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-resume-telemetry-"));
  try {
    const parent = SessionManager.create(dir, dir, { id: "session-1" });
    const writer = setup(parent, "1");
    writer.start("startup");
    parent.appendMessage({ role: "user", content: "fixture text", timestamp: 1 });
    assert.ok(parent.getSessionFile());
    const reopened = SessionManager.open(parent.getSessionFile()!);
    const resume = setup(reopened, "1");
    resume.start("startup");
    resume.start("resume");
    resume.start("reload");
    const entries = reopened.getEntries().filter((entry) => entry.type === "custom");
    assert.deepEqual(entries.map((entry) => entry.data), [
      { version: 1, session_key: "01a19d13538f9a89ccae04632f1f2011bf37e781c347be2c8c2e30b615332305", reason: "startup" },
      { version: 1, session_key: "01a19d13538f9a89ccae04632f1f2011bf37e781c347be2c8c2e30b615332305", reason: "resume" },
      { version: 1, session_key: "01a19d13538f9a89ccae04632f1f2011bf37e781c347be2c8c2e30b615332305", reason: "reload" },
    ]);
    assert.ok(entries.every((entry) => entry.customType === "ai-agent-kit:pi-lifecycle"));
    assert.doesNotMatch(JSON.stringify(entries), /session-1|fixture text/);
    assert.deepEqual(reopened.buildSessionProjection().messages, [
      { role: "user", content: "fixture text", timestamp: 1 },
    ]);

    const fork = SessionManager.forkFrom(reopened.getSessionFile()!, dir, dir, { id: "session-2" });
    setup(fork, "1").start("fork");
    const forked = fork.getEntries().filter((entry) => entry.type === "custom");
    assert.deepEqual(forked.slice(0, -1), entries);
    assert.deepEqual(forked.at(-1)?.data, { version: 1, session_key: "7c07b3f6d81f39e90f44f71a81ec6ef94033993b1700dc045b9be63ca5fedb24", reason: "fork" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
