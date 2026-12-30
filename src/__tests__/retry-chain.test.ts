import { afterEach, describe, expect, it, vi } from "vitest";

import type { FallbackConfig } from "@/config/types";
import { handleRetry } from "@/core/fallback";
import { cleanupSession, setCurrentModel, setSessionOriginalAgent } from "@/state/context-state";
import { removeSession } from "@/state/session-state";

import { createMockContext } from "./mocks";

const SESSION = "retry-chain-session";

const noopLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

afterEach(() => {
  cleanupSession(SESSION);
  removeSession(SESSION);
  vi.clearAllMocks();
});

function promptedModels(prompt: ReturnType<typeof vi.fn>): string[] {
  return prompt.mock.calls
    .map((call) => (call[0] as { body?: { model?: { modelID: string } } }).body?.model?.modelID)
    .filter((modelID): modelID is string => modelID !== undefined);
}

// Model cooldowns are process-wide, so every test uses its own provider.
describe("V1 fallback chain after retries run out", () => {
  it("moves on to the next model when a fallback model also runs out of retries", async () => {
    const config = makeConfig(["chain-advance/b", "chain-advance/c"]);
    const prompt = vi.fn().mockResolvedValue(undefined);
    const context = createMockContext({ prompt });
    setSessionOriginalAgent(SESSION, "build");

    setCurrentModel(SESSION, "chain-advance", "a");
    await handleRetry(SESSION, config, noopLogger, context);
    // chat.params reports the fallback model as the current model; it fails too.
    setCurrentModel(SESSION, "chain-advance", "b");
    await handleRetry(SESSION, config, noopLogger, context);

    expect(promptedModels(prompt)).toEqual(["b", "c"]);
  });

  it("does not pick the primary model again when it is also in the chain", async () => {
    const config = makeConfig(["chain-primary/a", "chain-primary/b"]);
    const prompt = vi.fn().mockResolvedValue(undefined);
    const context = createMockContext({ prompt });
    setSessionOriginalAgent(SESSION, "build");

    setCurrentModel(SESSION, "chain-primary", "a");
    await handleRetry(SESSION, config, noopLogger, context);

    expect(promptedModels(prompt)).toEqual(["b"]);
  });

  it("does not pick the failed model again when cooldownMs is 0", async () => {
    const config = { ...makeConfig(["chain-zero/b", "chain-zero/c"]), cooldownMs: 0 };
    const prompt = vi.fn().mockResolvedValue(undefined);
    const context = createMockContext({ prompt });
    setSessionOriginalAgent(SESSION, "build");

    setCurrentModel(SESSION, "chain-zero", "b");
    await handleRetry(SESSION, config, noopLogger, context);

    expect(promptedModels(prompt)).toEqual(["c"]);
  });
});

function makeConfig(defaultFallback: string[]): FallbackConfig {
  return {
    enabled: true,
    autoUpdate: false,
    defaultFallback,
    defaultLargeContextModel: false,
    defaultMinContextRatio: 0.1,
    agents: {},
    cooldownMs: 60_000,
    maxRetries: 0,
    logging: false,
  };
}
