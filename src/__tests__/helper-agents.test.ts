import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  config: {
    enabled: true,
    autoUpdate: false,
    defaultFallback: ["fake/b", "fake/c"],
    defaultLargeContextModel: false as const,
    defaultMinContextRatio: 0.1,
    agents: {},
    cooldownMs: 60_000,
    maxRetries: 2,
    logging: false,
  },
}));

vi.mock("@/config/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/config")>();
  return { ...actual, loadConfig: vi.fn(() => hoisted.config) };
});

import { CUT_STREAM_ERROR_MARKER } from "@/config/constants";
import { createPlugin } from "@/core/plugin";
import {
  armCutLimit,
  cleanupSession,
  getCurrentModel,
  getOriginalModel,
  getSessionOriginalAgent,
  setActiveFallbackParams,
} from "@/state/context-state";
import { removeSession } from "@/state/session-state";
import { isInternalHelperAgent, skipsChatParams } from "@/utils/agent";

import { createMockContext } from "./mocks";

const SID = "untitled-session";

interface ChatParamsOutput {
  options: object;
  temperature?: number;
}

type ChatParams = (input: Record<string, unknown>, output: ChatParamsOutput) => Promise<void>;

function chatParamsRequest(agent: string, modelID: string) {
  return {
    sessionID: SID,
    agent,
    // chat.params receives the SDK shape: { providerID, id }.
    model: { providerID: "fake", id: modelID, limit: { context: 200000 } },
    provider: {},
  };
}

async function buildPlugin() {
  const ctx = createMockContext({
    messages: vi.fn().mockResolvedValue({ data: [] }),
  });
  const hooks = (await createPlugin(ctx)) as Record<string, unknown>;
  return { ctx, chatParams: hooks["chat.params"] as ChatParams };
}

afterEach(() => {
  cleanupSession(SID);
  removeSession(SID);
  vi.clearAllMocks();
});

describe("host-internal helper agents", () => {
  it("are the built-in hidden agents, matched by normalized name", () => {
    expect(isInternalHelperAgent("title")).toBe(true);
    expect(isInternalHelperAgent("Summary")).toBe(true);
    expect(isInternalHelperAgent("compaction")).toBe(true);
    expect(isInternalHelperAgent("build")).toBe(false);
    expect(isInternalHelperAgent("general")).toBe(false);
    expect(isInternalHelperAgent(undefined)).toBe(false);
    // Only the title and summary requests skip chat.params entirely.
    expect(skipsChatParams("title")).toBe(true);
    expect(skipsChatParams("summary")).toBe(true);
    expect(skipsChatParams("compaction")).toBe(false);
  });

  it("never become the original agent; title and summary also leave the session model alone", async () => {
    const { chatParams } = await buildPlugin();

    // OpenCode 1.19.6 sends the title request first, in the user's session, with the
    // title agent's own model when one is configured.
    await chatParams(chatParamsRequest("title", "c"), { options: {} });
    await chatParams(chatParamsRequest("summary", "c"), { options: {} });
    expect(getSessionOriginalAgent(SID)).toBeUndefined();
    expect(getCurrentModel(SID)).toBeUndefined();
    expect(getOriginalModel(SID)).toBeUndefined();

    await chatParams(chatParamsRequest("build", "a"), { options: {} });
    expect(getSessionOriginalAgent(SID)).toBe("build");
    expect(getCurrentModel(SID)).toEqual({ providerID: "fake", modelID: "a" });
    expect(getOriginalModel(SID)).toEqual({ providerID: "fake", modelID: "a" });

    // Helper requests after the main one must not overwrite the session's agent or model.
    await chatParams(chatParamsRequest("title", "c"), { options: {} });
    await chatParams(chatParamsRequest("summary", "c"), { options: {} });
    expect(getSessionOriginalAgent(SID)).toBe("build");
    expect(getCurrentModel(SID)).toEqual({ providerID: "fake", modelID: "a" });
  });

  it("keep the model bookkeeping for the compaction request, but never make it the original agent", async () => {
    const { chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("build", "a"), { options: {} });

    // Previous behavior restored: the compaction request updates the current model like any
    // other request, so the large-context features keep their per-request model state.
    await chatParams(chatParamsRequest("compaction", "c"), { options: {} });
    expect(getCurrentModel(SID)).toEqual({ providerID: "fake", modelID: "c" });
    expect(getSessionOriginalAgent(SID)).toBe("build");

    await chatParams(chatParamsRequest("build", "a"), { options: {} });
    expect(getCurrentModel(SID)).toEqual({ providerID: "fake", modelID: "a" });
  });

  it("leave pending fallback params for the main request (title, summary)", async () => {
    const { chatParams } = await buildPlugin();
    setActiveFallbackParams(SID, { providerID: "fake", modelID: "b", temperature: 0.2 });

    const titleOutput: ChatParamsOutput = { options: {} };
    await chatParams(chatParamsRequest("title", "c"), titleOutput);
    const summaryOutput: ChatParamsOutput = { options: {} };
    await chatParams(chatParamsRequest("summary", "c"), summaryOutput);
    expect(titleOutput.temperature).toBeUndefined();
    expect(summaryOutput.temperature).toBeUndefined();

    const mainOutput: ChatParamsOutput = { options: {} };
    await chatParams(chatParamsRequest("build", "b"), mainOutput);
    expect(mainOutput.temperature).toBe(0.2);
  });

  it("never trigger the cut-stream refusal from the compaction request", async () => {
    const { chatParams } = await buildPlugin();
    armCutLimit(SID, "fake/c");

    await expect(
      chatParams(chatParamsRequest("compaction", "c"), { options: {} }),
    ).resolves.toBeUndefined();
    // The refusal is still armed for the user's own request on that model.
    await expect(chatParams(chatParamsRequest("build", "c"), { options: {} })).rejects.toThrow(
      CUT_STREAM_ERROR_MARKER,
    );
  });
});
