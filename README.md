# pi-extensions

[![CI](https://github.com/DysektAI/pi-extensions/actions/workflows/ci.yml/badge.svg)](https://github.com/DysektAI/pi-extensions/actions/workflows/ci.yml)

Public-safe [Pi](https://github.com/earendil-works/pi) coding-agent extensions from DysektAI.

Install once, then customize via `/config` or granular package filters.

> [!NOTE]
> These features moved to their own packages and are no longer bundled here, so
> their tools are not registered twice. Install the ones you use with
> `pi install git:github.com/DysektAI/<package>`:
>
> - LSP tools and `/lsp`: [pi-lsp](https://github.com/DysektAI/pi-lsp)
> - Discord: [pi-cord](https://github.com/DysektAI/pi-cord). Existing Discord environment variables and `discord.json` paths still work.
> - Task Tracker: [pi-task-tracker](https://github.com/DysektAI/pi-task-tracker). Existing task state stays in Pi session history.
> - Goal: [pi-goal](https://github.com/DysektAI/pi-goal). It reads the judge model from `/config` and restores saved goals from Pi sessions.
> - TypeSafe Jev (`typesafe_ask`, `/jev`, and the Jev skills): [pi-jev](https://github.com/DysektAI/pi-jev)
> - Windows Desktop, with its Python driver: [pi-windows-desktop](https://github.com/DysektAI/pi-windows-desktop)


## Composer suggestions

Toggle **Composer suggestions** in `/config` or run `/config composer-suggestions`.
When enabled, Pi automatically offers one possible next request after a completed
reply. It sends the session model a bounded excerpt of recent requests, the
reply, and an active goal if available. It saves suggestions with the reply so
they can be recovered when you reopen that session branch.

With an empty composer, press **Tab** or **Right Arrow** to insert the selected
draft, or use **Alt+J**. Edit the draft and press **Enter** to send. Use
**Alt+Up / Alt+Down** to cycle through saved drafts without making requests.
Run **`/suggest`** for another draft. Pi asks before making that request when
recent cache evidence is missing.

Refreshes keep the reply context and previous suggestions in separate messages
so the earlier prompt remains a reusable prefix. Pi asks again when the rolling
list of earlier suggestions drops its oldest entry. It uses the SDK's reported
cache reads and writes as evidence, including for OpenAI Responses, Chat
Completions, and Morph. A subsequent request can still miss the provider's
cache. Automatic and manual generation both use limited context and can incur
provider usage. The setting is off by default.

## Installation

```bash
# Latest default branch (recommended; updates via `pi update`)
pi install git:github.com/DysektAI/pi-extensions

# Pinned release tag
pi install git:github.com/DysektAI/pi-extensions@v0.8.1

# Local checkout (development — loads directly from path without copying)
pi install /path/to/pi-extensions
```

Update or remove installed packages:
```bash
pi update git:github.com/DysektAI/pi-extensions
pi remove git:github.com/DysektAI/pi-extensions
```

For `startup-welcome`, set `"quietStartup": true` in `~/.pi/agent/settings.json`
to suppress Pi's native resource listing and avoid duplicate startup resources.
AI Agent Kit already sets this; standalone installations need this setting.

## Extensions

### UX & Interface
- **`config`**: Interactive `/config` menu for registered extension settings, subagent model chains, and helper roles.
- **`session-recap`**: Post-turn recap footer showing changes and intent; toggled via `/config recaps on|off`.
- **`custom-footer`**: Turn footer displaying token consumption, cost estimates, and cache hit metrics.
- **`tool-headers`**: Visual `[Tool Name]` headers, one-line folding for long bash commands, and link-styled paths.
- **`thinking-label`**: Bold `[Thinking]` header anchoring model reasoning blocks.
- **`path-links`**: Formats file path mentions in inline code as clickable terminal/editor links.
- **`clear-command`**: `/clear` alias for `/new` with complete display redraw.
- **`auto-title` & `status-tracker`**: Background session naming and active turn elapsed timers.
- **`continue-button`**: `/continue` command and `Ctrl+Shift+C` keybinding to resume turn generation.
- **`notes-box`**: Global `/note <text>` scratchpad and `/notes` overview.

### Execution & Context
- **`context-management`**: Proactive `turn_end` context compaction before Pi's native limits (`compaction.maxContextTokens`, per-model caps, GPT-5.6 family bounds) and `/clear-implement` clean handoffs ([details](#context-management--clear-implement)).
- **`subagent`**: Child agent delegation (`scout`, `plan`, `implement`, `review`) with runtime model resolution from `model-roles.json` ([docs](extensions/subagent/README.md)).

### Providers & Routing
- **`tokenrouter-provider`**: Dynamic provider for `api.tokenrouter.com` with automatic model capability detection. Reads `tokenrouter` from `auth.json`, the installed `tokenrouter-pool/tokenrouter-pool` wrapper, or `TOKENROUTER_API_KEY` (in that order).
- **`synthetic`**: Synthetic provider (`api.synthetic.new`). Reads `synthetic` from `auth.json` or `SYNTHETIC_API_KEY`.
- **`dysektlb-provider`**: Custom dynamic DysektLB gateway provider; reads `auth.json` or `DYSEKTLB_API_KEY` and respects `DYSEKTLB_BASE_URL` / `models.json`.
- **`freemodel-provider`**: Custom direct GPT/Claude gateway adapter using `FREEMODEL_API_KEY` or the Pi credential store.
- **`agentrouter-provider`**: Discovers models accessible to the configured key through AgentRouter's `/v1/models`, using Pi's native offline/cache/refresh lifecycle. `/agentrouter-refresh` forces a refresh.
- **`agentrouter-item-id-replay`**: Keeps portable call IDs and encrypted reasoning while removing resource-scoped replay IDs on AgentRouter Responses requests.
- **`startup-welcome`**: Dysekt startup branding and resource summary.
- **`default-model-warning`**: One non-blocking warning per startup/new session when the active model differs from the trusted effective `defaultProvider`/`defaultModel`. Reads settings only; never switches models or calls providers.
- **`kit-status`**: Optional AI Agent Kit drift notification adapter; uses its separately installed status script and stays quiet when the kit is absent.
- **`gh-body-guard`**: Blocks `bash` and `powershell` commands that post GitHub text inline (`gh pr comment --body`), using the AI Agent Kit's guard script; allows everything when the kit or Python is absent. A guardrail, not a security boundary.
- **`resume-telemetry`**: Local session lifecycle observations for the AI Agent Kit usage reporter. Set `PI_RESUME_TELEMETRY=1` before starting Pi to opt in. The extension adds the lifecycle reason and a derived session identifier to persistent Pi session logs. These entries stay out of model context. The reporter counts explicit in-session resumes. The extension skips CLI startup on an existing session file because Pi uses the same startup event for that case.
- **`morph-provider`**: Custom Morph adapter with authenticated model discovery and public list-price estimates from [Morph’s list pricing feed](https://www.morphllm.com/api/models/json?prices=list), corroborated by its [pricing page](https://www.morphllm.com/pricing) and [API guide](https://www.morphllm.com/amazon-ergo-api). The raw catalog without the list-price parameter can contain different rates and repeated IDs. Prices are USD per million tokens, validated by unit and cached privately; on feed failure, last-known or curated snapshot estimates may be stale. These are public list-price estimates, not account-specific invoices or standby discounts. A rejected key withdraws the provider. Specialized and unpriced unknown models are excluded by default; explicitly opting into unverified prices uses Pi’s required zero placeholders and labels totals as incomplete, not free. Reads `morph` from `auth.json` or `MORPH_API_KEY`; supports `MORPH_BASE_URL`, `MORPH_PRICING_URL` (same list-price schema), and `MORPH_MODELS_TIMEOUT_MS`. Moved from AI Agent Kit; remove the old local `morph-provider.ts` copy to avoid duplicate registration.
- **`vultr-provider`**: Discovers Vultr Serverless Inference chat models, including `:free` variants. A `vultr` entry in `auth.json` takes precedence over the installed `vultr-pool/vultr-pool` wrapper. Without either, the provider uses `VULTR_INFERENCE_API_KEY`. If the wrapper is selected at startup but cannot pick a key, Vultr is not registered and does not fall back to the environment key. With the pool, the extension runs the picker for catalog lookups and Pi reruns it for inference requests. No static `providers.vultr.models` list is needed. Vultr discovery does not require a `models.json` entry. If Vultr uses the pool wrapper rather than saved auth and you want `pool-guard` feedback, set `providers.vultr.apiKey` in `models.json` to `!bash "<absolute-path>/vultr-pool/vultr-pool"`. Supports `VULTR_BASE_URL`, `VULTR_MODELS_TTL_MS` (default 5 minutes), and `VULTR_MODELS_TIMEOUT_MS`. Refresh failures retain the last good catalog when available, except that authentication failures during stale-cache startup or background refresh withdraw the provider. A failed model-picker refresh retains the current registration and model list.
- **`megallm-provider`**: OpenAI-compatible adapter for MegaLLM endpoints.
- **`opencode-compat`**: Opt-in OpenCode Zen/Go request compatibility on upstream Pi 0.99.1+: session identifiers, client headers, and inert tool declarations for summaries and helper calls. Enable with `PI_OPENCODE_COMPAT=1` only when stock requests fail. Retains fork conventions without changing upstream adapters; live service acceptance can change independently.
- **`pool-guard`**: Request feedback for [AI Agent Kit](https://github.com/DysektAI/ai-agent-kit) key pools. Benches credentials with auth or quota failures and passes `Retry-After` to the pool engine. OpenRouter upstream limits and policy denials leave the credential selected. Successful paid-model replies can promote an exhausted OpenRouter credential back into the active pool. A session on a pool with no usable credential can switch to the first usable candidate, checking Pi's default model and then the session scope. Set `POOL_PYTHON` if `python3` is not on PATH.

### Integrations & Skills
- **`web-search`**: Brave, DuckDuckGo, and opt-in SearXNG web search and page fetch tools ([docs](extensions/web-search.README.md)).
- **`context7`**: Documentation query tools powered by Context7 CLI.
- **`auto-update`**: Opt-in automatic package update checks on startup or via `/auto-update`.

---

## Operational Details

### Configuration (`/config`)
`extensions/config/index.ts` manages settings registered dynamically by other extensions via `registerConfigSetting` (`_shared/config-settings.ts`).
Model roles (`recap`, `title`, `judge`) and ordered subagent fallback chains (`subagentModels`, `agentModels`) persist in `~/.pi/agent/model-roles.json`. Subagents resolve their model chain at spawn time, keeping agent markdown files clean of environment-specific model pins.
`/config export` (or `alt+e`) copies those model choices plus `defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `enabledModels`, `modelThinkingLevels` and registered settings as JSON; `/config import` on another machine (Windows ↔ WSL) pastes it, replaces those choices with the exported set (model and settings choices the export lacks are cleared; registered settings it lacks keep their value), then reloads. Only allowlisted keys and registered settings whose value is one of their declared `values` travel, so API keys and auth never leave the machine; never register a secret as a setting. Model keys are validated, and a failed import restores both files and any settings it changed.

### AgentRouter discovery

Configure `providers.agentrouter` in `models.json` with its base URL, API key source, and required `User-Agent` header. Authentication stays in Pi: the extension uses the resolved credential for discovery without reading or storing keys itself. Set `enabledModels` to include `agentrouter/*` so new models enter the scope automatically.

The authenticated `/v1/models` list is authoritative for account access; the public `/api/pricing` list is not. Discovery runs on session startup and model-picker refresh (at most every five minutes for the same key/endpoint), or immediately with `/agentrouter-refresh`. Pi's model store retains the last good catalog across runs and `--offline` prevents discovery requests. Startup always rechecks access; changing the key or endpoint bypasses the five-minute debounce. HTTP 401/403 withdraw stale models; timeouts, other HTTP failures, and malformed catalogs preserve the last good list.

IDs and supported endpoint types come from AgentRouter. Exact matches in Pi's built-in catalog supply input capabilities, reasoning levels, and token limits. GPT models use Responses, Claude uses Anthropic Messages when advertised, and other OpenAI-compatible models use Chat Completions. Unrecognized chat IDs get conservative text-only, non-reasoning 8K/2K limits; unsupported endpoint types are skipped. Use `modelOverrides` for verified gateway-specific differences. Upstream transport compatibility flags and billing rates are **not** copied: zero costs mean unknown gateway pricing, not necessarily free usage. A single GPT-6.1 Sol bootstrap model covers first startup without a cache; a successful discovery replaces it, even if the accessible list is empty.

### Provider catalogs
Pi loads extensions one at a time, so a provider that awaits its `/models` fetch delays every later extension by up to its timeout. `dysektlb`, `morph`, `tokenrouter`, and `synthetic` register their last cached catalog (`~/.pi/agent/.cache/*-models.json`) immediately and refresh it in the background (`_shared/cache-first.ts`); only the first run without a cache waits for the network. `vultr-provider` caches to `.cache/vultr-models.json` and implements Pi's `refreshModels` hook: a fresh cache (< 5 minutes) registers immediately with a background refresh, while a stale cache refreshes before registering so a newly published model is in the next provider probe; offline startup falls back to the cached list.

### Context Management & `/clear-implement`
`extensions/context-management.ts` hooks `turn_end` rather than waiting for Pi's fallback `agent_end` trigger:
- Enforces `compaction.maxContextTokens` and per-model limits (`compaction.modelOverrides`), compacting early to preserve buffer.
- Built-in bounds respect model-specific limits (e.g. GPT-5.6 family: Sol/Terra 200K, Luna 500K).
- `/clear-implement [notes]`: Generates an implementation-ready handoff summary, starts a clean session without brainstorming history, and immediately prompts the new session to begin. Original sessions remain accessible via `/resume`.

### Selective Extension Loading
Filter extensions in `~/.pi/agent/settings.json` using inclusion (`path`) or exclusion (`!path`):
```json
{
  "packages": [
    {
      "source": "git:github.com/DysektAI/pi-extensions",
      "extensions": [
        "extensions/config/**",
        "extensions/session-recap.ts",
        "extensions/context-management.ts",
        "!extensions/subagent/**"
      ]
    }
  ]
}
```

### Local Development Loop
When developing extensions in this repository:
1. Link your checkout: `pi install /absolute/path/to/pi-extensions`.
2. **Never edit directly inside `~/.pi/agent/git/...`**: That directory is a git mirror fast-forwarded by `pi update`, which discards local uncommitted edits.
3. Validate changes with `npm test` before committing.

### Upstream Compatibility Validation

`npm test` runs the normal extension tests. The additional integration suite requires a built
upstream Pi 0.99.1 checkout, with its `pi-ai`, `pi-coding-agent`, and `pi-tui` workspace packages
linked into this checkout's `node_modules/@earendil-works/`. Run:

```bash
PI_UPSTREAM_ROOT=/path/to/built/upstream/pi npm run test:upstream
```

The suite uses isolated settings and fake credentials. It loads every extension with upstream's
loader and tests native provider composition, custom models, Zen/Go API payloads and compaction. Network responses are mocked; the suite does
not use your account or prove that a provider's live access policy accepts the requests.

Horizontal code-block rules remain a fork renderer preference. Upstream's current extension
API does not expose that layout setting; this package does not change it through private APIs.
