import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { supportsStockSdk } from "./node-version.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = join(repo, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");

for (const mode of ["print", "json"] as const) {
  test("full Pi package returns its final " + mode + " output and exits without credentials", {
    skip: supportsStockSdk(process.versions.node) ? false : "Stock SDK requires Node 22.19+",
  }, () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-print-exit-"));
    try {
      const home = join(dir, "home");
      const agent = join(dir, "agent");
      const cwd = join(dir, "work");
      for (const path of [home, agent, cwd]) mkdirSync(path);
      // Deliberately do not inherit API keys, custom settings, proxies or project resources.
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        COMSPEC: process.env.COMSPEC,
        PATHEXT: process.env.PATHEXT,
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        XDG_CONFIG_HOME: home,
        XDG_DATA_HOME: home,
        XDG_CACHE_HOME: home,
        TEMP: dir,
        TMP: dir,
        TMPDIR: dir,
        PI_CODING_AGENT_DIR: agent,
        PI_OFFLINE: "1",
        CI: "1",
      };
      const result = spawnSync(process.execPath, [
        cli, "--no-extensions", "--extension", repo,
        "--extension", join(repo, "tests", "fixtures", "print-mode-provider.ts"),
        "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp", "--no-tools", "--no-session",
        "--provider", "exit-regression", "--model", "local", "--thinking", "off",
        ...(mode === "json" ? ["--mode", "json"] : ["--print"]),
        "Reply exactly PRINT_MODE_EXIT_OK",
      ], { cwd, env, encoding: "utf8", timeout: 20_000, windowsHide: true });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /Failed to load extension:|Extension error \(/);
      if (mode === "print") {
        assert.equal(result.stdout.trim(), "PRINT_MODE_EXIT_OK");
      } else {
        const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
        const ended = events.find(event => event.type === "agent_end");
        assert.ok(ended, "agent_end must arrive before the process exits");
        assert.ok(ended.messages.some((message: any) => message.role === "assistant" &&
          message.content.some((block: any) => block.type === "text" && block.text === "PRINT_MODE_EXIT_OK")));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
