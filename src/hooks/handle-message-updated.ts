import { resetBackoff } from "@/state/session-state";

/**
 * An assistant message that completed without an error means the last request succeeded, so
 * the next retryable error starts the backoff over instead of continuing an earlier count.
 * session.idle cannot be used for this: it also fires right after session.error, while a
 * backoff retry is still waiting.
 */
export function handleMessageUpdated(event: { type: string; properties: unknown }): void {
  const props = event.properties as {
    info?: {
      sessionID?: string;
      role?: string;
      time?: { completed?: number };
      error?: unknown;
    };
  };
  const info = props.info;
  if (!info?.sessionID || info.role !== "assistant") return;
  if (info.time?.completed === undefined || info.error !== undefined) return;
  resetBackoff(info.sessionID);
}
