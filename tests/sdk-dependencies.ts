import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

test("test setup documents stock SDK dependency installation, not a retired fork", () => {
  const setup = readFileSync(new URL("../extensions/config/tests.ts", import.meta.url), "utf8");
  assert.equal(setup.includes("pi-fork"), false, "No retired-fork setup reference");
  assert.equal(setup.includes("npm ci"), true, "Stock SDK install command documented");
});

test("SDK keeps reviewed Undici in the lock and installed graph", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const resolutions = Object.entries(lock.packages as Record<string, { version?: string }>).filter(([name]) => name === "node_modules/undici" || name.endsWith("/node_modules/undici"));
  assert.ok(resolutions.length > 0, "The SDK must resolve a reviewed Undici dependency");
  for (const [, entry] of resolutions) assert.equal(entry.version, "8.12.4");
  const sdkRequire = createRequire(new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url));
  assert.equal(sdkRequire("undici/package.json").version, "8.12.4");
});

test("Pi coding agent resolves the patched semver in the lock and installed graph", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const resolutions = Object.entries(lock.packages as Record<string, { version?: string }>).filter(([name]) => name === "node_modules/semver" || name.endsWith("/node_modules/semver"));
  assert.ok(resolutions.length > 0, "The SDK must resolve patched semver");
  for (const [, entry] of resolutions) assert.equal(entry.version, "7.8.6");
  const sdkRequire = createRequire(new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url));
  assert.equal(sdkRequire("semver/package.json").version, "7.8.6");
});

test("Pi SDK dependencies and transitive packages use the same reviewed release", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const sdk = Object.entries(manifest.devDependencies).filter(([name]) => name.startsWith("@earendil-works/pi-"));
  assert.ok(sdk.length > 0);
  for (const [, version] of sdk) assert.equal(version, "1.12.0");
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const packages = Object.entries(lock.packages as Record<string, { version?: string }>).filter(([name]) => /(?:^|\/)node_modules\/@earendil-works\/pi-[^/]+$/.test(name));
  for (const [name] of sdk) assert.equal(lock.packages[`node_modules/${name}`]?.version, "1.12.0", name);
  for (const [name, entry] of packages) assert.equal(entry.version, "1.12.0", name);
});

test("SDK glob and WebSocket packages stay on the patched releases", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const patched = { minimatch: "11.0.31", "@isaacs/nonrecursive-glob-match": "1.1.14", ws: "8.23.4" };
  for (const [name, version] of Object.entries(patched)) {
    const resolutions = Object.entries(lock.packages as Record<string, { version?: string }>).filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`));
    assert.ok(resolutions.length > 0, `The SDK must resolve ${name}`);
    for (const [path, entry] of resolutions) assert.equal(entry.version, version, path);
    const installed = JSON.parse(readFileSync(new URL(`../node_modules/${name}/package.json`, import.meta.url), "utf8"));
    assert.equal(installed.version, version, `installed ${name}`);
  }
});
