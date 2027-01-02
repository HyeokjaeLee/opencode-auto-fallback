import {
  CONTEXT_OVERFLOW_PATTERNS,
  CUT_STREAM_ERROR_MARKER,
  IMMEDIATE_STATUS_CODES,
  PERMANENT_RATE_LIMIT_PATTERNS,
  PREFILL_NOT_SUPPORTED_PATTERNS,
  RETRYABLE_STATUS_CODES,
  TRANSIENT_ERROR_PATTERNS,
  UNSUPPORTED_CONTENT_PATTERNS,
} from "@/config/constants";
import type { FallbackDecision } from "@/config/types";

export function classifyError(
  statusCode: number | undefined,
  isRetryable: boolean | undefined,
  cooldownActive: boolean,
): FallbackDecision {
  if (cooldownActive) return { action: "ignore" };

  if (statusCode !== undefined && IMMEDIATE_STATUS_CODES.has(statusCode)) {
    return { action: "immediate", httpStatus: statusCode };
  }

  if (isRetryable === true) {
    return { action: "retry", httpStatus: statusCode, isRetryable: true };
  }

  if (isRetryable === false) {
    return { action: "immediate", httpStatus: statusCode, isRetryable: false };
  }

  if (statusCode !== undefined && RETRYABLE_STATUS_CODES.has(statusCode)) {
    return { action: "retry", httpStatus: statusCode };
  }

  return { action: "retry", httpStatus: statusCode, isRetryable };
}

export function isTransientErrorMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return TRANSIENT_ERROR_PATTERNS.some((pattern) => lower.includes(pattern));
}

export function isPermanentRateLimitMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return PERMANENT_RATE_LIMIT_PATTERNS.some((pattern) => lower.includes(pattern));
}

export function isContextOverflowError(message: string): boolean {
  const lower = message.toLowerCase();
  return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => lower.includes(pattern));
}

export function isUnsupportedContentError(message: string): boolean {
  const lower = message.toLowerCase();
  return UNSUPPORTED_CONTENT_PATTERNS.some((pattern) => lower.includes(pattern));
}

export function isPrefillNotSupportedError(message: string): boolean {
  const lower = message.toLowerCase();
  return PREFILL_NOT_SUPPORTED_PATTERNS.some((pattern) => lower.includes(pattern));
}

/** True for the error the plugin raises from chat.params after too many finish-less responses. */
export function isCutStreamLimitMessage(message: string): boolean {
  return message.includes(CUT_STREAM_ERROR_MARKER);
}

export function buildCutStreamLimitMessage(
  modelKey: string,
  count: number,
  maxRetries: number,
): string {
  return `${CUT_STREAM_ERROR_MARKER}: ${modelKey} ended ${count} responses without one (maxRetries ${maxRetries}), falling back`;
}
