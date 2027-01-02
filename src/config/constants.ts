export const IMMEDIATE_STATUS_CODES: ReadonlySet<number> = new Set([401, 402, 403]);

export const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504, 529]);

export const BACKOFF_BASE_MS = 2000;

export const TRANSIENT_ERROR_PATTERNS: readonly string[] = [
  "rate limit",
  "too many requests",
  "overloaded",
  "capacity exceeded",
  "econnrefused",
  "econnreset",
  "epipe",
  "etimedout",
  "eai_again",
  "fetch failed",
  "connection refused",
  "connection reset",
  "socket hang up",
  "network error",
];

export const PERMANENT_RATE_LIMIT_PATTERNS: readonly string[] = [
  "usage limit",
  "quota exceeded",
  "credit balance",
  "billing",
  // OpenCode Go plan gate, served as HTTP 429 once the free tier is used up (issue #14).
  "switch to an opencode go model",
];

/** Hard cap on V2 fallback switches within one fallback run of a session (issue #14). */
export const MAX_V2_FALLBACK_SWITCHES = 10;

/**
 * Host-internal helper agents: the OpenCode built-in hidden agents (verified on 1.19.6)
 * that run inside the user's session through the same hooks. They never own the session:
 * they are not recorded as its original agent and never trigger the cut-stream refusal.
 */
export const INTERNAL_HELPER_AGENTS: ReadonlySet<string> = new Set([
  "title",
  "summary",
  "compaction",
]);

/**
 * Helper agents whose requests skip chat.params entirely. The compaction request keeps the
 * model bookkeeping (current model, limits, model-change handling) that the large-context
 * features rely on.
 */
export const SKIPPED_HELPER_AGENTS: ReadonlySet<string> = new Set(["title", "summary"]);

/** Tool name the host assigns to a tool call whose arguments did not parse (truncated stream). */
export const INVALID_TOOL_NAME = "invalid";

/**
 * Marker of the error raised from chat.params once a model ended more responses than
 * maxRetries without a finish reason. The host reports it back as session.error.
 */
export const CUT_STREAM_ERROR_MARKER =
  "[opencode-auto-fallback] stream ended without a finish reason";

export const UNSUPPORTED_CONTENT_PATTERNS: readonly string[] = [
  "functionality not supported",
  "unsupported content type",
  "does not support images",
  "image input is not supported",
  "not supported for images",
  "not support image input",
];

export const CONTEXT_OVERFLOW_PATTERNS: readonly string[] = [
  "context length",
  "maximum context",
  "too many tokens",
  "token limit",
  "context length exceeded",
  "maximum prompt length",
  "context window",
  "input too long",
  "request too large",
];

export const PREFILL_NOT_SUPPORTED_PATTERNS: readonly string[] = [
  "does not support assistant message prefill",
  "must end with a user message",
];

/** Delay after aborting a session before sending a new prompt (ms) */
export const ABORT_DELAY_MS = 300;

/** Max wait for the session.abort SDK call before proceeding anyway (ms) — aborts are best-effort. */
export const ABORT_TIMEOUT_MS = 5_000;

/** Max wait for a single session.get / session.status SDK call during subagent recovery (ms) */
export const SUBAGENT_LOOKUP_TIMEOUT_MS = 2_000;

/** Max total wait for a subagent session to become idle before giving up (ms) */
export const SUBAGENT_IDLE_TIMEOUT_MS = 5_000;

/** Poll interval while waiting for a subagent session to become idle (ms) */
export const SUBAGENT_IDLE_POLL_INTERVAL_MS = 250;

/** Total window to observe a session for assistant activity after a continuation prompt (ms) */
export const CONTINUATION_VERIFY_TIMEOUT_MS = 10_000;

/** Poll interval while observing for assistant activity (ms) */
export const CONTINUATION_VERIFY_POLL_INTERVAL_MS = 1_000;

/** Max wait for a single session.messages observation during continuation monitoring (ms) */
export const CONTINUATION_OBSERVE_TIMEOUT_MS = 2_000;

export const LARGE_CONTEXT_CONTINUATION = "Continue";
export const RETURN_CONTINUATION =
  "If there is remaining work from the previous task, continue it. Otherwise, provide a summary of what was completed.";

/** Max wait for an in-flight native compaction to finish before proceeding with the fallback replay (ms) */
export const COMPACTION_WAIT_TIMEOUT_MS = 60_000;

/** Poll interval while waiting for an in-flight native compaction (ms) */
export const COMPACTION_WAIT_POLL_INTERVAL_MS = 500;

export const COMPACTION_FALLBACK_TOKEN_LIMIT = 30_000;

/** Duration for standard toast notifications (ms) */
export const TOAST_DURATION_MS = 5_000;

/** Duration for long/important toast notifications (ms) */
export const TOAST_DURATION_LONG_MS = 8_000;

/** Default minimum fractional increase in context window required to trigger large context fallback */
export const DEFAULT_MIN_CONTEXT_RATIO = 0.1;

/** Fraction of context window at which idle handler triggers large context switching (0.95 = 95%) */
export const CONTEXT_THRESHOLD_RATIO = 0.95;

/** Estimated characters per token for rough context size estimation */
export const ESTIMATED_CHARS_PER_TOKEN = 4;
