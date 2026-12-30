/**
 * OpenCode V2 adapter for opencode-auto-fallback.
 *
 * OpenCode V2 (>= 2.0.x) loads plugins through `@opencode/plugin` and expects a
 * default export shaped as `{ id, setup }` (see `Plugin.define`). The V2 plugin
 * context is NOT the V1 `PluginInput`, so this adapter maps the subset of V1
 * behavior that has a faithful V2 equivalent:
 *
 *   - V1 `chat.params`  -> `ctx.session.hook("context", ...)`
 *   - V1 `event`        -> `ctx.event.subscribe()`
 *   - V1 error handling -> `ctx.session.hook("retry", ...)`
 *
 * V2 deliberately does not expose `session.summarize`, `session.revert`, or
 * `session.messages` to plugins. The V1-only features that depend on those APIs
 * therefore cannot be ported and remain V1-only:
 *
 *   - large-context model switching (needs `summarize` + message history)
 *   - prefill-not-supported recovery (needs `revert`)
 *   - compaction prompt injection (no V2 `experimental.session.compacting`)
 *
 * The full V1 implementation is preserved untouched and exposed as `server` on
 * the package default export, so OpenCode V1 (1.18.29+) keeps every feature.
 */

import { getFallbackChain, getRegisteredAgentNames, loadConfig } from "@/config/config";
import { BACKOFF_BASE_MS, MAX_V2_FALLBACK_SWITCHES } from "@/config/constants";
import type { FallbackConfig, FallbackModel } from "@/config/types";
import { classifyError, isPermanentRateLimitMessage } from "@/core/decision";
import {
  cleanupSession,
  getAndClearFallbackParams,
  getFallbackRun,
  getSessionCooldownModel,
  getSessionOriginalAgent,
  isRegisteredAgent,
  resetFallbackRun,
  setActiveFallbackParams,
  setCurrentModel,
  setRegisteredAgents,
  setSessionCooldownModel,
  setSessionOriginalAgent,
} from "@/state/context-state";
import { isModelInCooldown, markModelCooldown } from "@/state/provider-state";
import {
  activateCooldown,
  incrementBackoff,
  isCooldownActive,
  removeSession,
  resetBackoff,
  trackRetryAttempt,
} from "@/state/session-state";
import { serializeError } from "@/utils/error";
import { createLogger } from "@/utils/log";
import { formatModelKey } from "@/utils/model";
import type { Logger } from "@/utils/session-utils";

/** Stable identifier reported to OpenCode V2. Also scopes plugin storage. */
export const PLUGIN_ID = "opencode-auto-fallback";

/** Model reference as used by V2 session APIs (`Model.Ref`). */
export interface V2ModelRef {
  readonly id: string;
  readonly providerID: string;
  readonly variant?: string;
}

/** Mutable event passed to the V2 `retry` session hook. */
export interface V2SessionRetry {
  readonly sessionID: string;
  readonly agent: string;
  readonly model: V2ModelRef;
  readonly error: {
    readonly type: string;
    readonly message: string;
    readonly status?: number;
  };
  readonly attempt: number;
  decision: { retry: false } | { retry: true; delay: number };
}

/** Mutable event passed to the V2 `context` session hook. */
export interface V2SessionContext {
  readonly sessionID: string;
  readonly agent: string;
  readonly model: V2ModelRef;
  readonly options: {
    temperature?: number;
    topP?: number;
    maxTokens?: number;
    reasoningEffort?: string;
    thinking?: { type: "enabled" | "disabled"; budgetTokens?: number };
    [key: string]: unknown;
  };
}

interface V2Event {
  readonly type: string;
  readonly data?: Record<string, unknown>;
}

interface V2Registration {
  dispose: () => Promise<void>;
}

interface V2SessionHookMap {
  context: V2SessionContext;
  retry: V2SessionRetry;
}

type V2SessionHook = <Name extends keyof V2SessionHookMap>(
  name: Name,
  callback: (event: V2SessionHookMap[Name]) => Promise<void> | void,
) => Promise<V2Registration>;

/**
 * Minimal surface of the V2 plugin context used by this adapter. Declared
 * locally (rather than importing `Plugin.Context`) so the published types stay
 * self-contained and V1 consumers do not need the V2 packages installed.
 */
export interface V2ContextLike {
  readonly session: {
    readonly hook: V2SessionHook;
    readonly switchModel: (input: { sessionID: string; model: V2ModelRef }) => Promise<void>;
  };
  readonly event: {
    readonly subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<V2Event>;
  };
}

/**
 * V2 plugin entrypoint. Registers the mappable hooks and returns a cleanup
 * function that stops the event subscription.
 */
export async function setupV2(ctx: V2ContextLike): Promise<() => void> {
  const config = loadConfig();
  const logger = createLogger(config.logging);

  await logger.info("V2 adapter initialized", {
    enabled: config.enabled,
    defaultFallback: config.defaultFallback,
    agents: Object.keys(config.agents),
    maxRetries: config.maxRetries,
    cooldownMs: config.cooldownMs,
  });

  if (!config.enabled) {
    await logger.info("Plugin disabled via config (V2)");
    return () => {};
  }

  setRegisteredAgents(getRegisteredAgentNames(config));

  await ctx.session.hook("context", (event) => {
    handleContext(event, logger);
  });
  await ctx.session.hook("retry", async (event) => {
    await handleRetry(event, config, logger, ctx);
  });

  const controller = new AbortController();
  void subscribeEvents(ctx, controller.signal, logger);

  return () => {
    controller.abort();
  };
}

function handleContext(event: V2SessionContext, logger: Logger): void {
  if (event.agent && isRegisteredAgent(event.agent) && !getSessionOriginalAgent(event.sessionID)) {
    setSessionOriginalAgent(event.sessionID, event.agent);
  }

  // A model change must not clear the session cooldown: the plugin's own switch
  // lands here too, and clearing it there disabled the loop guard (issue #14).
  setCurrentModel(event.sessionID, event.model.providerID, event.model.id);

  const fallback = getAndClearFallbackParams(event.sessionID);
  if (!fallback) return;

  if (fallback.temperature !== undefined) event.options.temperature = fallback.temperature;
  if (fallback.topP !== undefined) event.options.topP = fallback.topP;
  if (fallback.maxTokens !== undefined) event.options.maxTokens = fallback.maxTokens;
  if (fallback.reasoningEffort !== undefined) {
    event.options.reasoningEffort = fallback.reasoningEffort;
  }
  if (fallback.thinking !== undefined) event.options.thinking = fallback.thinking;

  void logger.info("V2 applied fallback params", {
    sessionID: event.sessionID,
    model: formatModelKey(fallback),
  });
}

async function handleRetry(
  event: V2SessionRetry,
  config: FallbackConfig,
  logger: Logger,
  ctx: V2ContextLike,
): Promise<void> {
  const { sessionID, error } = event;

  const failedModel = { providerID: event.model.providerID, modelID: event.model.id };

  if (isCooldownActive(sessionID)) {
    // During the cooldown, errors from models that already failed in this run
    // are not acted on: they are late errors, or another actor put a failing
    // model back and switching away again would only loop (issue #14). Errors
    // from any other model, such as the fallback itself failing, still advance
    // the chain.
    const failedInRun = getFallbackRun(sessionID).failed.has(formatModelKey(failedModel));
    if (failedInRun || !getSessionCooldownModel(sessionID)) {
      event.decision = { retry: false };
      await logger.warn("V2 error from a model that already failed, not retrying during cooldown", {
        sessionID,
        model: formatModelKey(failedModel),
        status: error.status,
      });
      return;
    }
  }

  // Ignored late errors above must not touch the backoff of the current request.
  trackRetryAttempt(sessionID, event.attempt);

  if (isPermanentRateLimitMessage(error.message)) {
    await switchAndRetry(sessionID, event, "Permanent rate limit", logger, ctx, config);
    return;
  }

  const decision = classifyError(error.status, undefined, false);
  if (decision.action === "immediate") {
    await switchAndRetry(sessionID, event, "Immediate fallback", logger, ctx, config);
    return;
  }

  const backoffLevel = incrementBackoff(sessionID);
  if (backoffLevel <= config.maxRetries) {
    const delay = BACKOFF_BASE_MS * 2 ** (backoffLevel - 1);
    event.decision = { retry: true, delay };
    await logger.info("V2 retry scheduled", {
      sessionID,
      attempt: event.attempt,
      backoffLevel,
      delay,
      status: error.status,
    });
    return;
  }

  await switchAndRetry(sessionID, event, "Retries exhausted", logger, ctx, config);
}

/**
 * Switches to the next fallback model and keeps the failed request retryable
 * when a model was applied, so the original provider error is not surfaced to
 * the caller (issue #12).
 */
async function switchAndRetry(
  sessionID: string,
  event: V2SessionRetry,
  reason: string,
  logger: Logger,
  ctx: V2ContextLike,
  config: FallbackConfig,
): Promise<void> {
  // The next model starts with a fresh backoff, also after an immediate fallback.
  resetBackoff(sessionID);
  const failedModel = { providerID: event.model.providerID, modelID: event.model.id };
  const switched = await triggerFallback(
    sessionID,
    event.agent,
    failedModel,
    reason,
    logger,
    ctx,
    config,
  );
  event.decision = switched ? { retry: true, delay: 0 } : { retry: false };
}

/**
 * Switches the session to the next model of its fallback chain. The failed
 * model is the one the retry event reports, not the last model the plugin saw:
 * another actor may have changed it in between (issue #14). Models already tried
 * in the current run are skipped and the run is capped, so the walk always ends.
 */
async function triggerFallback(
  sessionID: string,
  agent: string,
  failedModel: { providerID: string; modelID: string },
  reason: string,
  logger: Logger,
  ctx: V2ContextLike,
  config: FallbackConfig,
): Promise<boolean> {
  const originalAgent = getSessionOriginalAgent(sessionID) ?? agent;

  // A fallback after the cooldown has expired starts a new run.
  if (!isCooldownActive(sessionID)) {
    resetFallbackRun(sessionID);
  }
  const run = getFallbackRun(sessionID);
  const failedKey = formatModelKey(failedModel);
  run.tried.add(failedKey);
  run.failed.add(failedKey);

  // A zero cooldown would disable the loop guards; keep a floor.
  const cooldownMs = Math.max(config.cooldownMs, 1000);
  activateCooldown(sessionID, cooldownMs);
  setSessionCooldownModel(sessionID, failedModel.providerID, failedModel.modelID);
  markModelCooldown(failedModel.providerID, failedModel.modelID, cooldownMs);

  if (run.switches >= MAX_V2_FALLBACK_SWITCHES) {
    await logger.error("V2 fallback switch cap reached", {
      sessionID,
      switches: run.switches,
      cap: MAX_V2_FALLBACK_SWITCHES,
    });
    return false;
  }

  const chain = getFallbackChain(config, originalAgent);
  if (chain.length === 0) {
    await logger.warn("V2 fallback: no chain configured", { sessionID, agent: originalAgent });
    return false;
  }

  for (const model of chain) {
    const key = formatModelKey(model);
    if (run.tried.has(key) || isModelInCooldown(model.providerID, model.modelID)) {
      continue;
    }
    run.tried.add(key);
    if (await applyFallbackModel(sessionID, model, reason, logger, ctx)) {
      run.switches++;
      return true;
    }
  }

  await logger.error("V2 fallback chain exhausted", {
    sessionID,
    chainLength: chain.length,
    tried: [...run.tried],
  });
  return false;
}

async function applyFallbackModel(
  sessionID: string,
  model: FallbackModel,
  reason: string,
  logger: Logger,
  ctx: V2ContextLike,
): Promise<boolean> {
  try {
    setActiveFallbackParams(sessionID, model);
    const modelRef: V2ModelRef =
      model.variant !== undefined
        ? { id: model.modelID, providerID: model.providerID, variant: model.variant }
        : { id: model.modelID, providerID: model.providerID };
    await ctx.session.switchModel({ sessionID, model: modelRef });
    // No continuation prompt: the host honors decision.retry by re-sending the
    // failed request on the new model, so a prompt would queue a second turn.
    await logger.info("V2 fallback switched model", {
      sessionID,
      model: formatModelKey(model),
      reason,
    });
    return true;
  } catch (err) {
    await logger.warn("V2 fallback switch failed", {
      sessionID,
      model: formatModelKey(model),
      reason,
      error: serializeError(err),
    });
    return false;
  }
}

async function subscribeEvents(
  ctx: V2ContextLike,
  signal: AbortSignal,
  logger: Logger,
): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe({ signal })) {
      handleEvent(event);
    }
  } catch (err) {
    if (!signal.aborted) {
      await logger.warn("V2 event subscription ended", { error: serializeError(err) });
    }
  }
}

function handleEvent(event: V2Event): void {
  switch (event.type) {
    case "session.deleted": {
      const sessionID = readSessionID(event.data);
      if (sessionID) {
        cleanupSession(sessionID);
        removeSession(sessionID);
      }
      break;
    }
    case "session.model.selected": {
      const sessionID = readSessionID(event.data);
      const model = readModelRef(event.data);
      if (sessionID && model) {
        setCurrentModel(sessionID, model.providerID, model.id);
      }
      break;
    }
    default:
      break;
  }
}

function readSessionID(data: Record<string, unknown> | undefined): string | undefined {
  if (!data) return undefined;
  const value = data.sessionID;
  return typeof value === "string" ? value : undefined;
}

function readModelRef(
  data: Record<string, unknown> | undefined,
): { providerID: string; id: string } | undefined {
  if (!data) return undefined;
  const value = data.model;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const providerID = record.providerID;
  const id = record.id;
  if (typeof providerID !== "string" || typeof id !== "string") return undefined;
  return { providerID, id };
}
