import type { FallbackConfig } from "@/config/types";
import {
  armCutLimit,
  getCurrentModel,
  madeToolProgress,
  noteToolPart,
  recordCutResponse,
  resetCutResponses,
} from "@/state/context-state";
import { resetBackoff } from "@/state/session-state";
import { formatModelKey } from "@/utils/model";
import type { Logger } from "@/utils/session-utils";

interface MessageUpdatedInfo {
  sessionID?: string;
  id?: string;
  role?: string;
  providerID?: string;
  modelID?: string;
  time?: { completed?: number };
  error?: unknown;
  finish?: string;
  summary?: boolean;
}

/**
 * A response the host ended cleanly before the model finished: completed, no error, and
 * finish reason "unknown" (what the host records when the provider sent none). Normal
 * stops, tool calls and length limits carry their own finish reason; aborted and failed
 * ones carry an error or no finish at all (an abort between two requests completes the
 * message with neither); compaction summaries are flagged. Only these are counted.
 */
function endedWithoutFinishReason(info: MessageUpdatedInfo): boolean {
  return info.summary !== true && info.finish === "unknown";
}

/**
 * An assistant message that completed without an error means the last request succeeded, so
 * the next retryable error starts the backoff over instead of continuing an earlier count.
 * session.idle cannot be used for this: it also fires right after session.error, while a
 * backoff retry is still waiting.
 *
 * A response that ended without a finish reason is the exception: OpenCode 1.19 raises no
 * session.error for it and re-requests the same model on its own, so the plugin counts
 * those responses and, once they exceed maxRetries, refuses the next request from
 * chat.params to hand the turn over to the fallback chain.
 */
export async function handleMessageUpdated(
  event: { type: string; properties: unknown },
  config: FallbackConfig,
  logger: Logger,
): Promise<void> {
  const props = event.properties as { info?: MessageUpdatedInfo };
  const info = props.info;
  if (!info?.sessionID || info.role !== "assistant") return;
  if (info.time?.completed === undefined || info.error !== undefined) return;

  const withoutFinish = endedWithoutFinishReason(info);
  if (withoutFinish && !madeToolProgress(info.sessionID, info.id ?? "")) {
    const model = info.modelID
      ? { providerID: info.providerID ?? "", modelID: info.modelID }
      : getCurrentModel(info.sessionID);
    const modelKey = model ? formatModelKey(model) : "unknown";
    const count = recordCutResponse(info.sessionID, info.id ?? "");
    if (count > config.maxRetries) {
      armCutLimit(info.sessionID, modelKey);
      await logger.warn("Response ended without a finish reason too often, refusing next request", {
        sessionID: info.sessionID,
        model: modelKey,
        count,
        maxRetries: config.maxRetries,
      });
    } else {
      await logger.info("Response ended without a finish reason", {
        sessionID: info.sessionID,
        model: modelKey,
        count,
        maxRetries: config.maxRetries,
      });
    }
    return;
  }

  if (withoutFinish) {
    await logger.info("Response ended without a finish reason after a tool call, not counted", {
      sessionID: info.sessionID,
    });
  }
  resetBackoff(info.sessionID);
  resetCutResponses(info.sessionID);
}

/** `message.part.updated` of a tool part: the host streams parts before completing the message. */
export function handlePartUpdated(event: { type: string; properties: unknown }): void {
  const props = event.properties as {
    part?: {
      type?: string;
      messageID?: string;
      sessionID?: string;
      tool?: string;
      state?: { status?: string };
    };
  };
  const part = props.part;
  if (part?.type !== "tool" || !part.sessionID || !part.messageID) return;
  noteToolPart(part.sessionID, part.messageID, part.tool, part.state?.status);
}
