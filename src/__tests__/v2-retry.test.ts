import { afterEach, describe, expect, it, vi } from "vitest";

import type { FallbackConfig } from "@/config/types";
import { cleanupSession } from "@/state/context-state";
import { removeSession } from "@/state/session-state";
import { setupV2 } from "@/v2";

const hoisted = vi.hoisted(() => {
  const config: FallbackConfig = {
    enabled: true,
    autoUpdate: false,
    defaultFallback: ["zai/glm-5.1", "zai/glm-5.2"],
    defaultLargeContextModel: false,
    defaultMinContextRatio: 0.1,
    agents: {
      "v2-retry-agent": { fallback: ["zai/glm-5.1"] },
      "v2-retry-agent-b": { fallback: ["zai/glm-5.2"] },
    },
    cooldownMs: 60000,
    maxRetries: 2,
    logging: false,
  };
  return { config };
});

vi.mock("@/config/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/config")>();
  return { ...actual, loadConfig: vi.fn(() => hoisted.config) };
});

type RetryCallback = (event: RetryEvent) => Promise<void> | void;

interface RetryEvent {
  sessionID: string;
  agent: string;
  model: { providerID: string; id: string };
  error: { type: string; message: string; status?: number };
  attempt: number;
  decision: { retry: false } | { retry: true; delay: number };
}

function createMockV2Context() {
  const hooks: Record<string, RetryCallback> = {};
  const switchModel = vi.fn().mockResolvedValue(undefined);
  const prompt = vi.fn().mockResolvedValue(undefined);
  return {
    hooks,
    switchModel,
    prompt,
    session: {
      hook: vi.fn((name: string, callback: RetryCallback) => {
        hooks[name] = callback;
        return Promise.resolve({ dispose: vi.fn() });
      }),
      switchModel,
      prompt,
    },
    event: {
      subscribe: vi.fn(() => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.resolve({ done: true as const, value: undefined }),
        }),
      })),
    },
  };
}

function makeRetryEvent(overrides?: Partial<RetryEvent>): RetryEvent {
  return {
    sessionID: "ses_retry_test",
    agent: "v2-retry-agent",
    model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
    error: { type: "provider.error", message: "Usage limit reached for free tier", status: 429 },
    attempt: 1,
    decision: { retry: false },
    ...overrides,
  };
}

afterEach(() => {
  cleanupSession("ses_retry_test");
  removeSession("ses_retry_test");
  vi.restoreAllMocks();
});

describe("V2 retry hook after fallback switch (issue #12)", () => {
  it("keeps the request retryable so the original 429 is not surfaced to the caller", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx as never);

    const event = makeRetryEvent();
    await ctx.hooks.retry(event);

    expect(ctx.switchModel).toHaveBeenCalledWith({
      sessionID: "ses_retry_test",
      model: { id: "glm-5.1", providerID: "zai" },
    });
    expect(event.decision).toEqual({ retry: true, delay: 0 });

    cleanup();
  });

  it("does not retry when no fallback model could be applied", async () => {
    const ctx = createMockV2Context();
    ctx.switchModel.mockRejectedValue(new Error("model unavailable"));
    const cleanup = await setupV2(ctx as never);

    const event = makeRetryEvent({ agent: "v2-retry-agent-b" });
    await ctx.hooks.retry(event);

    expect(ctx.switchModel).toHaveBeenCalled();
    expect(event.decision).toEqual({ retry: false });

    cleanup();
  });
});

describe("V2 fallback continuation prompt", () => {
  it("sends no prompt after switching: the host retries the failed request itself", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx as never);

    const event = makeRetryEvent();
    await ctx.hooks.retry(event);

    expect(ctx.switchModel).toHaveBeenCalledTimes(1);
    expect(ctx.prompt).not.toHaveBeenCalled();
    expect(event.decision).toEqual({ retry: true, delay: 0 });

    cleanup();
  });
});

describe("V2 backoff per request", () => {
  const rateLimit = { type: "provider.error", message: "Too many requests", status: 429 };

  it("gives every new request its own retries", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx as never);

    // Three separate requests, each hitting one 429 that its retry then clears. The host
    // counts attempts per request, so each first retry arrives with attempt 2.
    for (let request = 0; request < 3; request++) {
      const event = makeRetryEvent({ error: rateLimit, attempt: 2 });
      await ctx.hooks.retry(event);
      expect(event.decision).toEqual({ retry: true, delay: 2000 });
    }
    expect(ctx.switchModel).not.toHaveBeenCalled();

    cleanup();
  });

  it("still counts the retries of one request and then switches", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx as never);

    const first = makeRetryEvent({ error: rateLimit, attempt: 2 });
    await ctx.hooks.retry(first);
    const second = makeRetryEvent({ error: rateLimit, attempt: 3 });
    await ctx.hooks.retry(second);
    const third = makeRetryEvent({ error: rateLimit, attempt: 4 });
    await ctx.hooks.retry(third);

    expect(first.decision).toEqual({ retry: true, delay: 2000 });
    expect(second.decision).toEqual({ retry: true, delay: 4000 });
    expect(ctx.switchModel).toHaveBeenCalledTimes(1);
    expect(third.decision).toEqual({ retry: true, delay: 0 });

    cleanup();
  });

  it("gives the next model fresh retries after an immediate fallback", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx as never);

    await ctx.hooks.retry(makeRetryEvent({ error: rateLimit, attempt: 2 }));
    await ctx.hooks.retry(
      makeRetryEvent({
        error: { type: "provider.error", message: "Forbidden", status: 403 },
        attempt: 3,
      }),
    );
    expect(ctx.switchModel).toHaveBeenCalledTimes(1);

    const onFallback = makeRetryEvent({
      model: { providerID: "zai", id: "glm-5.1" },
      error: rateLimit,
      attempt: 4,
    });
    await ctx.hooks.retry(onFallback);
    expect(onFallback.decision).toEqual({ retry: true, delay: 2000 });

    cleanup();
  });
});
