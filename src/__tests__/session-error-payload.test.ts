import { afterEach, describe, expect, it, vi } from "vitest";

import type { FallbackConfig } from "@/config/types";
import { handleSessionError } from "@/hooks/handle-session-error";
import { cleanupSession, setLargeContextPhase } from "@/state/context-state";
import { removeSession } from "@/state/session-state";

import { createMockContext } from "./mocks";

const SESSION = "error-payload-session";

const noopLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

// MessageOutputLengthError carries `data: { [key: string]: unknown }` in the SDK, so `message`
// may be missing entirely.
function outputLengthEvent() {
  return {
    type: "session.error",
    properties: {
      sessionID: SESSION,
      error: { name: "MessageOutputLengthError", data: {} },
    },
  };
}

afterEach(() => {
  cleanupSession(SESSION);
  removeSession(SESSION);
  vi.clearAllMocks();
});

describe("session.error without a message", () => {
  it("does not throw and reaches error classification", async () => {
    await expect(
      handleSessionError(makeConfig(), noopLogger, createMockContext(), outputLengthEvent()),
    ).resolves.toBeUndefined();

    const messages = noopLogger.info.mock.calls.map((call) => String(call[0]));
    expect(messages).toContain("session.error detected");
  });

  it("does not throw while a large-context summary is running", async () => {
    setLargeContextPhase(SESSION, "summarizing");

    await expect(
      handleSessionError(makeConfig(), noopLogger, createMockContext(), outputLengthEvent()),
    ).resolves.toBeUndefined();
  });
});

function makeConfig(): FallbackConfig {
  return {
    enabled: true,
    autoUpdate: false,
    defaultFallback: [],
    defaultLargeContextModel: false,
    defaultMinContextRatio: 0.1,
    agents: {},
    cooldownMs: 60_000,
    maxRetries: 0,
    logging: false,
  };
}
