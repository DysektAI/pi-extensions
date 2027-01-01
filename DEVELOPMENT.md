# Development

## Sources of truth

| Concern | Source |
|---------|--------|
| Pi providers, UI extensions, and kit-status adapter | **this repo** |
| Your Pi profile (settings, models, prompts, themes) | agent kit / `~/.pi/agent` |
| Personal/private extensions (e.g. workers, Orca) | keep only under `~/.pi/agent/extensions` or a private package |

## Safe local install

From a machine where this checkout is the intended runtime package:

```bash
pi install C:\Users\You\Documents\Github\pi-extensions
pi list
```

Local path packages are referenced from settings without copying files, so edits
here apply on next Pi start or `/reload` (for auto-discovered package paths).

## Never edit the installed git clone

`pi install git:github.com/<owner>/<repo>` checks the package out to
`~/.pi/agent/git/github.com/<owner>/<repo>` — a **managed mirror** that
`pi update` fast-forwards to `origin/main`. It is not a workspace:

- a commit made there never reaches your checkout, and a later fetch/reset
  can discard it;
- uncommitted edits there never reach your checkout at all — Pi keeps running
  the last pushed code while your local copy looks "fixed".

Both failure modes shipped the same bug: MiMo V2.6 (a 1M-token model) showed a
128k context window because the fix sat uncommitted in one checkout and
`origin/main` still had a commit made in the other. Work only in your own clone
and finish the loop:

```bash
npm test && git status                      # green tests, clean tree
git push origin main                        # CI runs on main
pi update                                   # refresh the installed clone
git -C ~/.pi/agent/git/github.com/DysektAI/pi-extensions status  # clean
```

Definition of done — in **both** your clone and the installed clone: no
stashes, no uncommitted/untracked files, `main` equal to `origin/main`.
An uncommitted fix is an unfixed bug.

## Avoid duplicate loading

If the same extension exists as:

1. a file under `~/.pi/agent/extensions/foo.ts`, **and**
2. this package,

Pi may load both. After installing this package, remove or rename the **managed
public** loose copies under `~/.pi` only after verifying load order. Keep personal
directories (`devin-worker`, `orca-*`, etc.).

## Splitting `/config` and recap

- `extensions/config/index.ts` — command + role pickers + registry menu
- `extensions/session-recap.ts` — recap footer only; registers `recaps` setting
- `_shared/config-settings.ts` — `registerConfigSetting` API
- `_shared/model-roles.ts` — role storage helpers

Other extensions should register settings rather than re-registering `/config`.

## Tests

Unit tests run with the built-in Node test runner, which strips TypeScript
types natively (no `tsx`). No live Pi runtime or API keys are needed:

```bash
npm test
```

Run `npm run verify` before pushing. It runs the strict TypeScript check across
all extensions and tests, then the unit tests. `npm run typecheck` runs only the
type check. The pinned Pi SDK development dependencies provide the same types
to the editor; run `npm ci` after updating this checkout.
Use Node 22.19+ on the 22.x line, or Node 23.8+. Earlier Node 23 releases lack the Zstandard support required by the locked Pi SDK dependencies.
The Pi 1.12.0 SDK pins `minimatch@11.0.13` and `semver@7.8.6` directly; the
latter is the patched release for [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6).
A development override keeps `standardwebhooks@1.1.1` (pulled in by
`@anthropic-ai/sdk`). Overrides also hold `minimatch@11.0.31`,
`@isaacs/nonrecursive-glob-match@1.1.14` and `ws@8.23.4` above the vulnerable
versions the SDK resolves; drop them once the SDK requires patched releases.
`pi-coding-agent@1.12.0` pins the vetted `undici@8.12.4`
itself, and `tests/sdk-dependencies.ts` checks that both it and semver stay resolved.
None of these pins reach the packed output: the SDK is a
devDependency and `npm pack` ships no `node_modules`. CI still audits the full
development dependency graph — do not downgrade the SDK with
`npm audit fix --force` or omit development dependencies to bypass that gate.

Test files live next to the code they cover as `extensions/<name>/tests.ts`
(shared helpers use `extensions/_shared/<name>.tests.ts`); the `test` script
picks both up by glob. The print/JSON exit regression runs the actual pinned Pi CLI
with the full package, an isolated agent directory and an in-memory provider (no
credentials or inference requests). Repository-level tests in `tests/` are listed
explicitly, so add new ones to the `test` script. Tests run without a
transpiler, so use `.ts` extensions on relative imports and only erasable
TypeScript syntax (no enums, namespaces, or parameter properties);
`erasableSyntaxOnly` in `tsconfig.json` enforces this. Prefer importing
dependency-free modules (e.g. `pure.ts`) over `@earendil-works/*`.
CI (`.github/workflows/ci.yml`) runs `npm run verify` on every push to `main`
and every PR, on Ubuntu and Windows across Node 22 and 24.

## Secrets

No shipped extension may contain a live credential, trial key, or fallback token.
The reference pattern is a machine-private `~/.pi/agent/auth.json` entry (env var
as fallback; see `readAuthKey` in `extensions/_shared/agent-dir.ts`) and no
network call when unconfigured.

## Releases

Bump `package.json` version, tag `vX.Y.Z`, and pin installs with `@vX.Y.Z`.
Pinned git refs are not moved by `pi update --extensions`; reinstall with the
new ref to upgrade intentionally. Put the version bump in the commit the tag
points at, tag only when CI is green on `main`, and push the tag
(`git tag -a vX.Y.Z -m "vX.Y.Z: …" && git push origin vX.Y.Z`).
