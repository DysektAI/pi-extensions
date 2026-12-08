import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("Discord implementation is owned by pi-cord, not bundled twice", () => {
  for (const path of ["../extensions/discord.ts", "../extensions/_shared/discord-auth.ts", "../extensions/_shared/discord-auth.tests.ts"]) {
    assert.equal(existsSync(fileURLToPath(new URL(path, import.meta.url))), false, `${path} must stay in the standalone package`);
  }
});

test("task tracker is distributed through pi-task-tracker", () => {
  const legacy = fileURLToPath(new URL("../extensions/task-tracker.ts", import.meta.url));
  assert.equal(existsSync(legacy), false, "the bundled task tracker would duplicate the standalone package");
});

test("the Windows desktop extension and driver are distributed together by pi-windows-desktop", () => {
  const legacy = fileURLToPath(new URL("../extensions/windows-desktop/", import.meta.url));
  assert.equal(existsSync(legacy), false, "the bundled Windows desktop extension would load by default");
});

test("Goal is distributed through pi-goal", () => {
  const legacy = fileURLToPath(new URL("../extensions/goal/", import.meta.url));
  assert.equal(existsSync(legacy), false, "the bundled Goal would duplicate the standalone package");
});
