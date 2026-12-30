import { afterEach, describe, expect, it, vi } from "vitest";

import type { FallbackConfig } from "@/config/types";
import { cleanupSession } from "@/state/context-state";
import { activateCooldown, isCooldownActive, removeSession } from "@/state/session-state";
import { setupV2 } from "@/v2";

const hoisted = vi.hoisted(() => {
  const config: FallbackConfig = {
    enabled: true,
    autoUpdate: false,
    defaultFallback: [],
    defaultLargeContextModel: false,
    defaultMinContextRatio: 0.1,
    agents: {},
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

const SESSION = "ses_deleted_test";

function createContextWithEvents(events: Array<{ type: string; data?: Record<string, unknown> }>) {
  return {
    session: {
      hook: vi.fn(() => Promise.resolve({ dispose: vi.fn() })),
      switchModel: vi.fn().mockResolvedValue(undefined),
      prompt: vi.fn().mockResolvedValue(undefined),
    },
    event: {
      subscribe: vi.fn(() => ({
        [Symbol.asyncIterator]: () => {
          let index = 0;
          return {
            next: () =>
              Promise.resolve(
                index < events.length
                  ? { done: false as const, value: events[index++] }
                  : { done: true as const, value: undefined },
              ),
          };
        },
      })),
    },
  };
}

afterEach(() => {
  cleanupSession(SESSION);
  removeSession(SESSION);
  vi.restoreAllMocks();
});

describe("V2 session.deleted", () => {
  it("drops the session cooldown state, not only the context state", async () => {
    activateCooldown(SESSION, 60000);
    expect(isCooldownActive(SESSION)).toBe(true);

    const ctx = createContextWithEvents([
      { type: "session.deleted", data: { sessionID: SESSION } },
    ]);
    const cleanup = await setupV2(ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(isCooldownActive(SESSION)).toBe(false);
    cleanup();
  });
});
