import { getAgentLargeContextModel } from "@/config/config";
import type { FallbackConfig } from "@/config/types";
import {
  classifyError,
  isContextOverflowError,
  isCutStreamLimitMessage,
  isPermanentRateLimitMessage,
  isPrefillNotSupportedError,
  isUnsupportedContentError,
} from "@/core/decision";
import { handleImmediate, handlePrefillNotSupportedRetry, handleRetry } from "@/core/fallback";
import { handleLargeContextReturn, handleLargeContextSwitch } from "@/core/large-context";
import {
  clearActiveFallbackParams,
  clearCompactionTarget,
  clearOpencodeCompacting,
  consumePluginAbortMark,
  deleteLargeContextPhase,
  deleteRestoreModel,
  getAndClearCompactionTarget,
  getCurrentModel,
  getLargeContextPhase,
  getMaxSelfCompactionCycles,
  getSessionCooldownModel,
  getSessionOriginalAgent,
  incrementSelfCompactionCount,
  isRegisteredAgent,
  resetSelfCompactionCount,
  setCompactionTarget,
} from "@/state/context-state";
import { isCooldownActive } from "@/state/session-state";
import { isSameModel } from "@/utils/model";
import type { Logger } from "@/utils/session-utils";
import { prepareSessionForPrompt } from "@/utils/subagent";

import type { PluginInput } from "@opencode-ai/plugin";

export async function handleSessionError(
  config: FallbackConfig,
  logger: Logger,
  context: PluginInput,
  event: { type: string; properties: unknown },
): Promise<void> {
  const props = event.properties as {
    sessionID?: string;
    error?: {
      name: string;
      data: {
        message?: string;
        statusCode?: number;
        isRetryable?: boolean;
        providerID?: string;
      };
    };
  };
  const sessionID = props.sessionID;
  if (!sessionID) {
    await logger.warn("session.error event without sessionID", { event });
    return;
  }

  const err = props.error;
  if (!err) {
    await logger.info("session.error event without error payload", {
      sessionID,
    });
    return;
  }

  if (err.name === "MessageAbortedError") {
    if (consumePluginAbortMark(sessionID)) {
      await logger.info("Plugin-initiated abort (fallback/switch), ignoring", { sessionID });
    } else {
      await logger.info("User-initiated abort, ignoring", { sessionID });
    }
    return;
  }

  if (err.data.message && isPermanentRateLimitMessage(err.data.message)) {
    await logger.info("Permanent rate limit / credit error, skipping context overflow check", {
      sessionID,
      message: err.data.message,
    });
  } else if (err.data.message && isContextOverflowError(err.data.message)) {
    const agent = getSessionOriginalAgent(sessionID);
    const parsedModel = agent ? getAgentLargeContextModel(config, agent) : null;

    if (parsedModel && agent && isRegisteredAgent(agent)) {
      // Aborting a task-tool child session cancels its parent's task call (issue #4) —
      // children and unknown-ownership sessions are only used once confirmed idle.
      const recovery = await prepareSessionForPrompt(sessionID, context, logger);
      if (recovery === "not-ready") {
        await logger.error(
          "Context overflow recovery skipped: session not ready for replacement prompt",
          { sessionID },
        );
        return;
      }

      const phase = getLargeContextPhase(sessionID);

      if (phase === "active") {
        const target = getAndClearCompactionTarget(sessionID);

        if (target === "default") {
          await logger.info("Error: manual compact overflow during active phase, switching back", {
            sessionID,
          });
          clearOpencodeCompacting(sessionID);
          resetSelfCompactionCount(sessionID);
          await handleLargeContextReturn(sessionID, config, context, logger);
          return;
        }

        const selfCount = incrementSelfCompactionCount(sessionID);

        if (selfCount > getMaxSelfCompactionCycles()) {
          await logger.info("Error: max self-compaction cycles reached, switching back", {
            sessionID,
            selfCompactionCount: selfCount,
          });
          resetSelfCompactionCount(sessionID);
          await handleLargeContextReturn(sessionID, config, context, logger);
          return;
        }

        setCompactionTarget(sessionID, "large");
        try {
          await context.client.session.summarize({
            path: { id: sessionID },
            body: {
              providerID: parsedModel.providerID,
              modelID: parsedModel.modelID,
            },
          });
        } catch {
          clearCompactionTarget(sessionID);
          clearOpencodeCompacting(sessionID);
        }
        return;
      }

      const switched = await handleLargeContextSwitch(
        sessionID,
        parsedModel,
        context,
        logger,
        err.data.message,
      );
      if (switched) return;
    } else {
      const curModel = getCurrentModel(sessionID);
      await logger.info("Error: context overflow for non-registered agent, manual compact", {
        sessionID,
      });
      try {
        await context.client.session.summarize({
          path: { id: sessionID },
          ...(curModel
            ? {
                body: {
                  providerID: curModel.providerID,
                  modelID: curModel.modelID,
                },
              }
            : {}),
        });
        return;
      } catch {
        await logger.info(
          "Error: manual compact failed for non-registered agent, falling through",
          {
            sessionID,
          },
        );
      }
    }
  }

  if (err.data.message && isUnsupportedContentError(err.data.message)) {
    await logger.warn("Unsupported content error, skipping retry/fallback", {
      sessionID,
      message: err.data.message,
    });
    return;
  }

  if (err.data.message && isPrefillNotSupportedError(err.data.message)) {
    const result = await handlePrefillNotSupportedRetry(sessionID, logger, context);
    if (result === "retried") return;
    if (result === "not-ready") return;
    await logger.info("Prefill retry exhausted, routing to immediate fallback", { sessionID });
    await handleImmediate(sessionID, config, logger, context);
    return;
  }

  const phase = getLargeContextPhase(sessionID);
  if (
    phase === "summarizing" &&
    err.data.message?.includes("Tool call not allowed while generating summary")
  ) {
    const agent = getSessionOriginalAgent(sessionID);
    const parsedModel = agent ? getAgentLargeContextModel(config, agent) : null;
    if (parsedModel) {
      await logger.info("Compaction tool call blocked, retrying summarize after session prep", {
        sessionID,
        model: `${parsedModel.providerID}/${parsedModel.modelID}`,
      });
      try {
        // Child/unknown-ownership sessions are never aborted here (issue #4).
        const recovery = await prepareSessionForPrompt(sessionID, context, logger);
        if (recovery === "not-ready") {
          throw new Error("session not ready for summarize retry");
        }

        await context.client.session.summarize({
          path: { id: sessionID },
          body: {
            providerID: parsedModel.providerID,
            modelID: parsedModel.modelID,
          },
        });
      } catch (retryErr) {
        await logger.warn("Compaction retry failed, clearing phase", {
          sessionID,
          error: String(retryErr),
        });
        deleteLargeContextPhase(sessionID);
        clearActiveFallbackParams(sessionID);
        deleteRestoreModel(sessionID);
      }
    } else {
      await logger.warn("Compaction failed but no model to retry, clearing phase", { sessionID });
      deleteLargeContextPhase(sessionID);
    }
    return;
  }

  // Raised by this plugin from chat.params after the host re-requested a model that kept
  // ending responses without a finish reason: those were the retries, go straight to the chain.
  if (err.data.message && isCutStreamLimitMessage(err.data.message)) {
    await logger.info("Too many responses without a finish reason, falling back immediately", {
      sessionID,
      message: err.data.message,
    });
    await handleImmediate(sessionID, config, logger, context);
    return;
  }

  const isAuthError = err.name === "ProviderAuthError";
  const isModelNotFoundError =
    err.name === "ProviderModelNotFoundError" ||
    Boolean(err.data.message?.includes("Model not found"));
  const statusCode: number | undefined = err.data.statusCode;
  const isRetryable: boolean | undefined =
    isAuthError || isModelNotFoundError ? false : err.data.isRetryable;

  await logger.info("session.error detected", {
    sessionID,
    errorName: err.name,
    statusCode,
    isRetryable,
    message: err.data.message,
  });

  const cooldownActive = isCooldownActive(sessionID);
  if (cooldownActive) {
    const currentModel = getCurrentModel(sessionID);
    const cooldownModel = getSessionCooldownModel(sessionID);
    if (currentModel && cooldownModel && !isSameModel(currentModel, cooldownModel)) {
      await logger.info("Model changed during cooldown, allowing error through", {
        sessionID,
        currentModel,
        cooldownModel,
      });
    } else {
      await logger.info("session.error during cooldown, ignoring", {
        sessionID,
      });
      return;
    }
  }

  const decision = classifyError(statusCode, isRetryable, false);

  if (decision.action === "immediate") {
    await logger.info("Immediate error via session.error", {
      sessionID,
      httpStatus: decision.httpStatus,
      isRetryable: decision.isRetryable,
    });
    await handleImmediate(sessionID, config, logger, context);
    return;
  }

  if (decision.action === "retry") {
    await logger.info("Retryable error via session.error", {
      sessionID,
      httpStatus: decision.httpStatus,
      isRetryable: decision.isRetryable,
    });
    await handleRetry(sessionID, config, logger, context);
  }
}
