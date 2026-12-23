import { afterEach, describe, expect, it, vi } from "vitest";

import type { FallbackConfig } from "@/config/types";
import { isPermanentRateLimitMessage } from "@/core/decision";
import { cleanupSession, getFallbackRun } from "@/state/context-state";
import { removeSession } from "@/state/session-state";
import { setupV2 } from "@/v2";

const hoisted = vi.hoisted(() => {
  const config: FallbackConfig = {
    enabled: true,
    autoUpdate: false,
    defaultFallback: [],
    defaultLargeContextModel: false,
    defaultMinContextRatio: 0.1,
    agents: {
      "loop-a": { fallback: ["loopa/m1", "loopa/m2", "loopa/m3"] },
      "loop-b": { fallback: ["loopb/m1", "loopb/m2", "loopb/m3"] },
      "loop-c": { fallback: ["loopc/m1", "loopc/m2", "loopc/m3"] },
      "loop-d": { fallback: ["loopd/m1", "loopd/m2"] },
      "loop-e": {
        fallback: Array.from({ length: 14 }, (_, i) => `loope/m${i + 1}`),
      },
      "loop-f": { fallback: ["loopf/m1", "loopf/m2"] },
      "loop-g": { fallback: ["loopg/m1", "loopg/m2", "loopg/m3"] },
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

const SESSION = "ses_loop_test";
const RATE_LIMIT = { type: "provider.error", message: "Free usage limit reached", status: 429 };

interface ModelRef {
  providerID: string;
  id: string;
}

interface RetryEvent {
  sessionID: string;
  agent: string;
  model: ModelRef;
  error: { type: string; message: string; status?: number };
  attempt: number;
  decision: { retry: false } | { retry: true; delay: number };
}

interface ContextEvent {
  sessionID: string;
  agent: string;
  model: ModelRef;
  options: Record<string, unknown>;
}

type HookCallback = (event: never) => Promise<void> | void;

function createMockV2Context() {
  const hooks: Record<string, HookCallback> = {};
  const switchModel = vi
    .fn<(input: { sessionID: string; model: ModelRef }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const prompt = vi.fn().mockResolvedValue(undefined);
  return {
    switchModel,
    prompt,
    retry: (event: RetryEvent) => (hooks.retry as (e: RetryEvent) => Promise<void>)(event),
    context: (event: ContextEvent) => (hooks.context as (e: ContextEvent) => void)(event),
    session: {
      hook: vi.fn((name: string, callback: HookCallback) => {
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

function ref(key: string): ModelRef {
  const [providerID, id] = key.split("/");
  return { providerID, id };
}

function retryEvent(agent: string, model: string): RetryEvent {
  return {
    sessionID: SESSION,
    agent,
    model: ref(model),
    error: RATE_LIMIT,
    attempt: 1,
    decision: { retry: false },
  };
}

function contextEvent(agent: string, model: string): ContextEvent {
  return { sessionID: SESSION, agent, model: ref(model), options: {} };
}

function switchedTo(ctx: ReturnType<typeof createMockV2Context>): string[] {
  return ctx.switchModel.mock.calls.map(([input]) => `${input.model.providerID}/${input.model.id}`);
}

afterEach(() => {
  cleanupSession(SESSION);
  removeSession(SESSION);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("V2 fallback loop guards (issue #14)", () => {
  it("does not let its own model switch cancel the session cooldown", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx);

    ctx.context(contextEvent("loop-a", "primary-a/model"));
    await ctx.retry(retryEvent("loop-a", "primary-a/model"));
    expect(switchedTo(ctx)).toEqual(["loopa/m1"]);

    // The switch lands: OpenCode runs the context hook with the new model.
    ctx.context(contextEvent("loop-a", "loopa/m1"));

    // A late error from the model we just left must not trigger another switch.
    const late = retryEvent("loop-a", "primary-a/model");
    await ctx.retry(late);
    expect(late.decision).toEqual({ retry: false });
    expect(switchedTo(ctx)).toEqual(["loopa/m1"]);

    cleanup();
  });

  it("stops instead of fighting a plugin that re-imposes the failing model", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx);

    ctx.context(contextEvent("loop-b", "primary-b/model"));
    await ctx.retry(retryEvent("loop-b", "primary-b/model"));
    ctx.context(contextEvent("loop-b", "loopb/m1"));

    // Another plugin switches the session back to the model that just failed.
    ctx.context(contextEvent("loop-b", "primary-b/model"));
    for (let i = 0; i < 5; i++) {
      const again = retryEvent("loop-b", "primary-b/model");
      await ctx.retry(again);
      expect(again.decision).toEqual({ retry: false });
    }

    expect(switchedTo(ctx)).toEqual(["loopb/m1"]);
    cleanup();
  });

  it("advances the chain when the fallback model itself fails", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx);

    await ctx.retry(retryEvent("loop-c", "primary-c/model"));
    ctx.context(contextEvent("loop-c", "loopc/m1"));

    const second = retryEvent("loop-c", "loopc/m1");
    await ctx.retry(second);
    ctx.context(contextEvent("loop-c", "loopc/m2"));

    expect(second.decision).toEqual({ retry: true, delay: 0 });
    expect(switchedTo(ctx)).toEqual(["loopc/m1", "loopc/m2"]);

    cleanup();
  });

  it("ignores errors from any model that already failed in the run", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx);

    await ctx.retry(retryEvent("loop-g", "primary-g/model"));
    await ctx.retry(retryEvent("loop-g", "loopg/m1"));
    expect(switchedTo(ctx)).toEqual(["loopg/m1", "loopg/m2"]);

    // A late error from the first failed model, or another plugin putting it back,
    // must not cause one more switch even though it is not the model just left.
    const late = retryEvent("loop-g", "primary-g/model");
    await ctx.retry(late);

    expect(late.decision).toEqual({ retry: false });
    expect(switchedTo(ctx)).toEqual(["loopg/m1", "loopg/m2"]);

    cleanup();
  });

  it("reaches a terminal state once every model in the run was tried", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx);

    await ctx.retry(retryEvent("loop-d", "primary-d/model"));
    await ctx.retry(retryEvent("loop-d", "loopd/m1"));
    const last = retryEvent("loop-d", "loopd/m2");
    await ctx.retry(last);

    expect(switchedTo(ctx)).toEqual(["loopd/m1", "loopd/m2"]);
    expect(last.decision).toEqual({ retry: false });

    cleanup();
  });

  it("caps fallback switches per session even with a long chain", async () => {
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx);

    let failing = "primary-e/model";
    let decision: RetryEvent["decision"] = { retry: true, delay: 0 };
    for (let i = 0; i < 20 && decision.retry; i++) {
      const event = retryEvent("loop-e", failing);
      await ctx.retry(event);
      decision = event.decision;
      const switched = switchedTo(ctx);
      failing = switched[switched.length - 1] ?? failing;
    }

    expect(decision).toEqual({ retry: false });
    expect(ctx.switchModel).toHaveBeenCalledTimes(10);

    cleanup();
  });

  it("starts a fresh run once the cooldown has expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
    const ctx = createMockV2Context();
    const cleanup = await setupV2(ctx);

    await ctx.retry(retryEvent("loop-f", "primary-f/model"));
    await ctx.retry(retryEvent("loop-f", "loopf/m1"));
    await ctx.retry(retryEvent("loop-f", "loopf/m2"));
    expect(switchedTo(ctx)).toEqual(["loopf/m1", "loopf/m2"]);

    vi.setSystemTime(new Date("2026-12-23T12:01:01Z"));
    const fresh = retryEvent("loop-f", "primary-f/model");
    await ctx.retry(fresh);

    expect(fresh.decision).toEqual({ retry: true, delay: 0 });
    expect(switchedTo(ctx)).toEqual(["loopf/m1", "loopf/m2", "loopf/m1"]);

    cleanup();
  });
});

describe("fallback run state cleanup (issue #14)", () => {
  it("drops the run when the session is cleaned up", () => {
    const run = getFallbackRun(SESSION);
    run.tried.add("loopx/m1");
    run.switches = 3;

    cleanupSession(SESSION);

    const fresh = getFallbackRun(SESSION);
    expect(fresh.switches).toBe(0);
    expect(fresh.tried.size).toBe(0);
  });
});

describe("permanent rate limit messages (issue #14)", () => {
  it("treats the OpenCode Go plan message as permanent", () => {
    expect(
      isPermanentRateLimitMessage(
        "OpenCode Go is active. Switch to an OpenCode Go model to keep going.",
      ),
    ).toBe(true);
  });
});
