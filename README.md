# opencode-auto-fallback

OpenCode plugin that automatically detects model errors and switches to a fallback model chain — with intelligent retry backoff for transient failures.

## Features

- **Two-tier classification**: immediate fallback for auth errors, exponential backoff retry for rate limits and transient failures, detected from structured SDK error data first, with text patterns for rate-limit messages
- **Unified agent config**: per-agent fallback chains, large context models, and thresholds in a single `agents` map with inheritance
- **Per-model timed cooldown**: failed models are skipped until cooldown expires (V1 marks a model after immediate fallbacks and when its retries run out, V2 after every fallback)
- **Default‑retry safety net**: any unrecognized error is treated as retryable
- **Zero config startup**: auto-generates `fallback.json` with sensible defaults on first run
- **Fallback notices**: on V1, a short notice is added to the session when a fallback is triggered (toasts are only used for auto-update); V2 shows no notices
- **Large context fallback**: automatically switches to a larger context model in-place when context fills up, then switches back after compaction with structured context preservation
- **Auto-update toggle**: optional automatic update checks on startup (disabled by default)

## OpenCode V1 & V2 Support

The plugin ships a single package that supports **both** OpenCode V1 and V2 through one default export:

- **OpenCode V1** (`>= 1.18.29`) loads the `server` field and gets the full feature set below.
- **OpenCode V2** (`>= 2.0.x`) loads the `id` / `setup` fields and gets the V2 subset described in [V2 Feature Parity](#v2-feature-parity).

> Older V1 releases (before object entrypoints) should import the named `AutoFallbackPlugin` export instead.

### V2 Feature Parity

OpenCode V2 does not expose `session.summarize`, `session.revert`, or `session.messages` to plugins, and it has no direct equivalent for the V1 `experimental.session.compacting` hook. As a result, some features are **V1-only** on the V2 runtime:

| Feature                                                                         | V1  | V2                                     |
| ------------------------------------------------------------------------------- | --- | -------------------------------------- |
| Error classification + retry with backoff                                       | ✅  | ✅                                     |
| Fallback chain on immediate errors (401/402/403, quota)                         | ✅  | ✅                                     |
| Per-model timed cooldown                                                        | ✅  | ✅                                     |
| Fallback model params (temperature, topP, maxTokens, reasoningEffort, thinking) | ✅  | ✅                                     |
| Large context model switching                                                   | ✅  | ❌ needs `summarize` + message history |
| Prefill-not-supported recovery                                                  | ✅  | ❌ needs `revert`                      |
| Compaction prompt injection                                                     | ✅  | ❌ no V2 compaction hook               |

The V2 adapter maps the V1 hooks as follows: `chat.params` → `ctx.session.hook("context", …)`, `event` → `ctx.event.subscribe()`, and error handling → `ctx.session.hook("retry", …)` with `ctx.session.switchModel` for fallback; the host then retries the failed request on the new model, so no continuation prompt is sent. The configuration format and logging are shared between both runtimes; cooldown handling and fallback notices differ.

## Installation

### 1. Register in opencode config

Add `"opencode-auto-fallback"` to the `plugin` array in `~/.config/opencode/opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-auto-fallback"],
}
```

### 2. Configuration

On first run, a default config is auto-created at `~/.config/opencode/fallback.json`. All features are **disabled by default** — set `enabled: true` to activate the plugin.

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/HyeokjaeLee/opencode-auto-fallback/main/docs/fallback.schema.json",
  "enabled": true,
  "autoUpdate": false,
  "defaultFallback": ["anthropic/claude-opus-4-7"],
  "defaultLargeContextModel": false,
  "defaultMinContextRatio": 0.1,
  "agents": {
    "reviewer": {
      "fallback": ["zai-coding-plan/glm-5.1"],
    },
    "Sisyphus - Ultraworker": {
      "fallback": [
        "opencode-go/deepseek-v4-pro",
        { "model": "openai/gpt-5.5", "temperature": 0.5 },
      ],
      "largeContextModel": "google/gemini-2.5-pro",
      "minContextRatio": 0.15,
    },
    "explore": {
      "fallback": ["anthropic/claude-sonnet-4"],
      "largeContextModel": false,
    },
  },
  "cooldownMs": 60000,
  "maxRetries": 2,
  "logging": false,
}
```

### Field Reference

#### Top-level fields

| Field                      | Type                          | Default | Description                                                                                                                                               |
| -------------------------- | ----------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                  | `boolean`                     | `false` | Enable/disable the plugin. Must be `true` for any behavior to work.                                                                                       |
| `autoUpdate`               | `boolean`                     | `false` | Automatically check for plugin updates on startup and install them. When `false`, updates must be done manually.                                          |
| `defaultFallback`          | `FallbackEntry[]`             | `[]`    | Fallback model chain used by agents that don't define their own `fallback`. When empty, only agents with an explicit `fallback` field trigger fallback.   |
| `defaultLargeContextModel` | `string \| false`             | `false` | Model to switch to when an agent's context window fills up. Inherited by agents without their own `largeContextModel`. Set `false` to disable by default. |
| `defaultMinContextRatio`   | `number`                      | `0.1`   | Minimum fractional increase in context window required to trigger large context fallback (default 10%). Inherited by agents without their own value.      |
| `agents`                   | `Record<string, AgentConfig>` | `{}`    | Per-agent configuration. Key is agent name (matched case-insensitively, whitespace ignored). See [Agent Config](#agent-config) below.                     |
| `cooldownMs`               | `number`                      | `60000` | Cooldown in milliseconds after a fallback. V1: after immediate fallbacks, and for a model whose retries ran out; V2: after every fallback (min 1000 ms).  |
| `maxRetries`               | `number`                      | `2`     | Maximum backoff retries per request before switching to the fallback chain. Exponential: 2s → 4s → 8s….                                                   |
| `logging`                  | `boolean`                     | `false` | Enable file-based logging to `$XDG_DATA_HOME/opencode/log/fallback.log` (default `~/.local/share/opencode/log/fallback.log`).                             |

#### Agent Config

Each entry in the `agents` map configures behavior for a specific agent. All fields are optional — omitted fields inherit from the top-level defaults.

| Field               | Type              | Inherited From             | Description                                                                                                        |
| ------------------- | ----------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `fallback`          | `FallbackEntry[]` | `defaultFallback`          | Fallback model chain for this agent. When set, it replaces `defaultFallback` for this agent.                       |
| `largeContextModel` | `string \| false` | `defaultLargeContextModel` | Model to switch to when this agent's context fills up. Set `false` to explicitly disable even if a default exists. |
| `minContextRatio`   | `number`          | `defaultMinContextRatio`   | Minimum context window increase ratio for this agent. Overrides the default.                                       |

**Inheritance rule**:

- `largeContextModel`, `minContextRatio`: per-agent field → top-level default → `false`/empty.
- `fallback`: if the agent defines an explicit `fallback`, that chain is used; otherwise `defaultFallback` applies.

#### Fallback Entry

Each entry in a fallback chain can be a simple string or an object with `model` key:

```jsonc
// Simple — provider/model format
"openai/gpt-5.5"

// With parameters — uses same "model" key
{
  "model": "openai/gpt-5.5",
  "variant": "high",
  "temperature": 0.5,
  "reasoningEffort": "medium",
  "maxTokens": 8192,
  "thinking": { "type": "enabled", "budgetTokens": 4096 }
}
```

| Field                   | Type     | Description                                         |
| ----------------------- | -------- | --------------------------------------------------- |
| `model`                 | `string` | Provider/model identifier (e.g. `openai/gpt-5.5`)   |
| `variant`               | `string` | Model variant (e.g. `high`, `medium`, `low`)        |
| `reasoningEffort`       | `string` | `none`, `minimal`, `low`, `medium`, `high`, `xhigh` |
| `temperature`           | `number` | Generation temperature (0–2)                        |
| `topP`                  | `number` | Top-p sampling (0–1)                                |
| `maxTokens`             | `number` | Maximum output tokens                               |
| `thinking.type`         | `string` | `enabled` or `disabled`                             |
| `thinking.budgetTokens` | `number` | Token budget for thinking                           |

### Agent Name Matching

Agent names in the `agents` map are matched **after normalization**: whitespace and zero-width characters are stripped, then lowercased.

```jsonc
// These all match the same agent:
"Sisyphus - Ultraworker"  // original display name
"sisyphus-ultraworker"    // normalized

// This does NOT match — it's a different string:
"sisyphus"  // won't match "Sisyphus - Ultraworker"
```

When using agents from `oh-my-openagent`, use the name as it appears in OpenCode session logs.

### Agent Registration

Any agent listed in the `agents` map is **registered**, whether or not it has a `largeContextModel`:

- **Fallback-only agents** (a `fallback` chain, no `largeContextModel`) are fully recognized: their chain is used, and fallback re-sends keep the original agent identity instead of switching to the server's default agent.
- **Large-context eligibility** is separate: only agents with an effective `largeContextModel` (explicit or inherited `defaultLargeContextModel`, minus `largeContextModel: false` opt-outs) participate in large-context switching.
- Native auto-compaction is disabled globally **only when at least one agent is large-context-eligible**. Fallback-only configs keep opencode's own compaction; in mixed configs, non-eligible agents fall back to a manual compaction safety net at the threshold.

### Auto Updates

When `autoUpdate: true`, the plugin checks for updates on every startup:

```
opencode starts → check npm registry → newer version? → bun/npm update → done
```

If the update fails, a toast notification appears with the manual update command: `bun update opencode-auto-fallback`.

### Large Context Fallback

When a large-context-**eligible** agent's context window fills up mid-task, the plugin automatically switches to a larger context model in the same session, continues work, then switches back after compaction. The switch triggers at **100% context usage**: the error handler catches the context overflow and switches immediately. The idle handler also checks at 95% of the model's input limit (`CONTEXT_THRESHOLD_RATIO`) as a safety net.

**Setup**: Set `defaultLargeContextModel` or per-agent `largeContextModel` to a model with a larger context window than the agent's default model.

```jsonc
{
  "enabled": true,
  "defaultLargeContextModel": "openai/gpt-5.5",
  "agents": {
    // Inherits defaultLargeContextModel
    "Sisyphus - Ultraworker": {
      "fallback": ["opencode-go/deepseek-v4-pro"],
    },
    // Uses its own large context model
    "hephaestus - deepagent": {
      "largeContextModel": "google/gemini-2.5-pro",
    },
    // Explicitly disabled — no large context fallback
    "explore": {
      "largeContextModel": false,
    },
  },
}
```

**Flow:**

```
original model working → context full → auto compact triggered
    → plugin switches model in-place to the large context model
    → session continues on large model (auto-continue enabled)
    → work completes → session compacts with context preservation
    → plugin switches back to original model
    → session continues with compacted context on original model
```

The `defaultMinContextRatio` (default `0.1` = 10%) prevents switching when the large model's context window is barely bigger than the current model's. For example, if the current model has 100K context and the large model has 105K, the 5% increase is below the 10% threshold — the overflow error is handled normally instead of switching models.

> **Note:** Manual `/compact` commands do **not** trigger large context fallback — only automatic compaction (when context fills up from an assistant response) activates it.

#### Behavior Details

- **In-Place Model Switch**: When compaction triggers, the plugin switches the model within the same session.
- **Auto-Continue Enabled**: Auto-continue is explicitly enabled during large context phases (`active`/`summarizing`) so the session keeps working.
- **Self-Compaction**: If the large model itself fills up, the plugin triggers self-compaction on the large model to preserve context.
- **Switch-Back via Compaction**: When work completes, the session compacts with the original model's context limit as guidance, then switches back.
- **Cooldown Safety**: If the large context model is in cooldown (e.g., from a previous error), the fallback is skipped and normal compaction proceeds.

#### Limitations

- **Subagent (task tool) sessions**: Task-dispatched child sessions are recovered **without aborting** them, because aborting a child cancels the parent's task call. The child is only re-prompted after it is confirmed idle. Whether the parent's task call receives the child's completed fallback answer depends on OpenCode's task-tool behavior — validate with your OpenCode version before relying on it for automation.
- **One-shot `opencode run` callers**: aborting the session at the context threshold terminates a one-shot CLI process, so a fire-and-forget continuation prompt cannot be delivered. For automated workloads that need large-context switching, call the HTTP API of a persistent `opencode serve` instance (`POST /session/:id/message`) instead of `opencode run`. Enable `logging: true` to capture diagnostics: the plugin logs `continuation lost — caller process likely exited (e.g. opencode run)` when it can still observe the session; a process that already exited cannot be logged.

## How It Works

### Error Classification

The plugin detects errors through `session.error` events (structured `statusCode` and `isRetryable` flags) and `session.status` events (message-based pattern matching for rate limits and transient errors).

| Error type                                    | Detection                                                         | Action                                                                                 |
| --------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **HTTP 401/402/403** (auth)                   | Status code in `IMMEDIATE_STATUS_CODES`                           | Immediate fallback                                                                     |
| **Retryable errors**                          | `isRetryable === true` from SDK                                   | Backoff retry (2s → 4s → 8s…) then fallback                                            |
| **Non-retryable errors**                      | `isRetryable === false`, auth / model-not-found                   | Immediate fallback                                                                     |
| **HTTP 429/5xx**                              | Status code in `RETRYABLE_STATUS_CODES`                           | Backoff retry then fallback                                                            |
| **Permanent rate limit**                      | Text patterns: "usage limit", "quota exceeded", etc.              | Immediate fallback                                                                     |
| **Transient errors**                          | Text patterns: "rate limit", "overloaded", etc.                   | Allow SDK retry up to `maxRetries`, then fallback                                      |
| **Stream ended without a finish reason** (V1) | Assistant message completed with `finish: "unknown"` and no error | Counted like retries: past `maxRetries` the next request is refused and the chain runs |
| **Unknown errors**                            | Default classification                                            | Backoff retry then fallback _(safety net)_                                             |

On OpenCode V2, the retry hook provides no `isRetryable` flag: HTTP 401/402/403 and permanent rate-limit messages fall back immediately, and everything else gets backoff retry, then fallback. The transient text patterns are not used on V2.

### Retry Flow

With the default `maxRetries: 2`:

```
1st failure → abort → wait 2s   → re-prompt with SAME model
2nd failure → abort → wait 4s   → re-prompt with SAME model
3rd failure → FALLBACK CHAIN: try next model in ordered list
```

The count is per request: once an answer succeeds, the next failure starts again at 2s. The model whose retries ran out is skipped by the chain until its cooldown expires, and a fallback model gets its own retries, so the chain moves on when the fallback model keeps failing too.

Immediate fallback errors (quota, auth) skip retries entirely and go straight to the fallback chain.

On OpenCode V1, a model stream that ends cleanly without a finish reason (no `finish_reason`, no `[DONE]`) produces no error event; OpenCode re-requests the same model on its own. The plugin counts those responses like retries: once they exceed `maxRetries`, it refuses the next request, which OpenCode reports back as an error, and the fallback chain takes over. Normal stops, tool calls and length limits carry a finish reason and are never counted, and a response that ran a tool call counts as progress even when its stream ends without one. OpenCode V2 reports such streams as errors itself, so the retry hook handles them.

### Fallback Chain

The plugin tries each model in the chain sequentially. Models in cooldown are automatically skipped. If all models are exhausted, the error is logged; on V1 a notice is also added to the session.

When an agent has its own `fallback` chain, that chain is used as-is; `defaultFallback` applies only to agents without an explicit chain. Listing an agent in `agents` — even with only a `fallback` chain and no `largeContextModel` — is enough to activate its chain and keep its agent identity on re-sends.

**V2 loop guards**: on OpenCode V2, while the cooldown is active, errors from models that already failed in the current fallback run are not retried. Models already tried in a fallback run are skipped, and a run is capped at 10 model switches; after that the error surfaces. A new run starts after the cooldown expires.

### Compatibility with Other Fallback Plugins

If another plugin with model fallback logic is installed alongside this one, place **`opencode-auto-fallback` first** in the plugin array. The first plugin in the list processes the model response first — by placing this plugin first, it intercepts the error before other fallback plugins see it.

```jsonc
// ✅ opencode-auto-fallback handles errors first
"plugin": ["opencode-auto-fallback", "other-fallback-plugin"]

// ❌ Other plugin may interfere
"plugin": ["other-fallback-plugin", "opencode-auto-fallback"]
```

## Development

```bash
# Install dependencies
bun install

# Type check
tsc --noEmit

# Typecheck + lint + format check
bun run check

# Build (tsup → dist/)
bun run build

# Run tests
bun vitest run

# Bump version (CI auto-publishes)
npm version patch --no-git-tag-version
git push
```
