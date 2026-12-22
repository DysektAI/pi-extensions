import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { supportsStockSdk } from "./node-version.ts";

const supportsSdk = supportsStockSdk(process.versions.node);
const recap = supportsSdk ? (await import("../extensions/session-recap.ts")).default : undefined;

test("recap timers are TUI-only, unrefed, and cleared on restart/shutdown", {
  skip: supportsSdk ? false : "Stock SDK requires Node 22.19+",
}, (t) => {
  const handlers = new Map<string, (event: unknown, ctx: Partial<ExtensionContext>) => void>();
  recap!({
    on: (name: string, handler: (event: unknown, ctx: Partial<ExtensionContext>) => void) => {
      handlers.set(name, handler);
      return () => {};
    },
    registerEntryRenderer: () => {},
  } as unknown as ExtensionAPI);
  const scheduled: Array<{ delay: number; unrefed: boolean }> = [];
  const cleared: unknown[] = [];
  t.mock.method(globalThis, "setTimeout", (_callback: unknown, delay: number) => {
    const handle = { delay, unrefed: false, unref() { this.unrefed = true; } };
    scheduled.push(handle);
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle: unknown) => { cleared.push(handle); });
  const end = (mode: ExtensionContext["mode"], hasUI: boolean) => handlers.get("agent_end")!({ messages: [] }, { mode, hasUI });
  end("print", false);
  end("json", false);
  end("rpc", true); // RPC offers dialogs; it is not a terminal UI.
  end("tui", false);
  assert.equal(scheduled.length, 0);
  end("tui", true);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.delay, 180_000);
  assert.equal(scheduled[0]!.unrefed, true);
  handlers.get("agent_start")!({}, {});
  assert.equal(cleared[0], scheduled[0]);
  end("tui", true);
  handlers.get("session_shutdown")!({}, {});
  assert.equal(cleared[1], scheduled[1]);
  handlers.get("session_shutdown")!({}, {});
  assert.equal(cleared.length, 2);
});
