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
import { cleanupSession, consumeCutLimit, recordCutResponse } from "@/state/context-state";
import { isModelInCooldown } from "@/state/provider-state";
import { removeSession } from "@/state/session-state";

import { createMockContext } from "./mocks";

const SID = "cut-stream-session";

type ChatParams = (input: Record<string, unknown>, output: { options: object }) => Promise<void>;
type EventHandler = (input: { event: { type: string; properties: unknown } }) => Promise<void>;

/** message.updated as OpenCode 1.19.6 emits it when a stream ends without a finish reason. */
function cutResponse(id: string, modelID: string) {
  return {
    event: {
      type: "message.updated",
      properties: {
        info: {
          id,
          sessionID: SID,
          role: "assistant",
          providerID: "fake",
          modelID,
          finish: "unknown",
          time: { created: 1, completed: 2 },
        },
      },
    },
  };
}

function completed(id: string, info: Record<string, unknown>) {
  return {
    event: {
      type: "message.updated",
      properties: { info: { id, sessionID: SID, role: "assistant", ...info } },
    },
  };
}

/** message.part.updated of a tool part, as the host emits it while the response streams. */
function toolPart(messageID: string, tool: string, status: string) {
  return {
    event: {
      type: "message.part.updated",
      properties: {
        part: {
          id: `prt_${messageID}`,
          messageID,
          sessionID: SID,
          type: "tool",
          tool,
          callID: `call_${messageID}`,
          state: { status, input: {} },
        },
      },
    },
  };
}

/** A response that streams a tool call and then ends without a finish reason. */
async function toolStepWithoutFinish(
  event: EventHandler,
  id: string,
  modelID: string,
  tool = "read",
) {
  await event(toolPart(id, tool, "pending"));
  await event(toolPart(id, tool, "running"));
  await event(toolPart(id, tool, "completed"));
  await event(cutResponse(id, modelID));
}

function chatParamsRequest(modelID: string) {
  return {
    sessionID: SID,
    agent: "build",
    model: { providerID: "fake", id: modelID, limit: { context: 200000 } },
    provider: {},
  };
}

async function buildPlugin(messages = { data: [] }) {
  const ctx = createMockContext({ messages: vi.fn().mockResolvedValue(messages) });
  const hooks = (await createPlugin(ctx)) as Record<string, unknown>;
  return {
    ctx,
    event: hooks.event as EventHandler,
    chatParams: hooks["chat.params"] as ChatParams,
    chatMessage: hooks["chat.message"] as (input: { sessionID: string }) => Promise<void>,
  };
}

afterEach(() => {
  cleanupSession(SID);
  removeSession(SID);
  vi.clearAllMocks();
});

describe("responses that end without a finish reason", () => {
  it("counts completed assistant messages without finish reason once per message", () => {
    expect(recordCutResponse(SID, "msg_1")).toBe(1);
    expect(recordCutResponse(SID, "msg_1")).toBe(1);
    expect(recordCutResponse(SID, "msg_2")).toBe(2);
    expect(consumeCutLimit(SID, "fake/a")).toBeUndefined();
  });

  it("does not count normal stops, tool calls, length limits, aborts or summaries", async () => {
    const { event } = await buildPlugin();

    for (const info of [
      { finish: "stop", time: { completed: 2 } },
      { finish: "tool-calls", time: { completed: 2 } },
      { finish: "length", time: { completed: 2 } },
      { finish: undefined, error: { name: "MessageAbortedError" }, time: { completed: 2 } },
      // A request the plugin aborted between two attempts completes with neither finish nor error.
      { finish: undefined, time: { completed: 2 } },
      { finish: "unknown", summary: true, time: { completed: 2 } },
      { finish: "unknown", time: { created: 1 } },
    ]) {
      await event(completed("msg_x", info));
    }

    expect(recordCutResponse(SID, "msg_1")).toBe(1);
  });

  it("refuses the next request for that model once the count exceeds maxRetries", async () => {
    const { event, chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("a"), { options: {} }); // the initial request

    await event(cutResponse("msg_1", "a"));
    await event(cutResponse("msg_2", "a"));
    await chatParams(chatParamsRequest("a"), { options: {} }); // second retry still allowed

    await event(cutResponse("msg_3", "a"));
    await expect(chatParams(chatParamsRequest("a"), { options: {} })).rejects.toThrow(
      CUT_STREAM_ERROR_MARKER,
    );
    // The refusal is consumed: a later request for the model is sent again.
    await chatParams(chatParamsRequest("a"), { options: {} });
  });

  it("only refuses the model that produced the finish-less responses", async () => {
    const { event, chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("a"), { options: {} });

    for (const id of ["msg_1", "msg_2", "msg_3"]) await event(cutResponse(id, "a"));
    await chatParams(chatParamsRequest("b"), { options: {} });

    // Switching models started the count over: one more cut on b is still within maxRetries.
    await event(cutResponse("msg_4", "b"));
    await expect(chatParams(chatParamsRequest("b"), { options: {} })).resolves.toBeUndefined();
  });

  it("starts over on a new user message", async () => {
    const { event, chatMessage, chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("a"), { options: {} });

    for (const id of ["msg_1", "msg_2", "msg_3"]) await event(cutResponse(id, "a"));
    await chatMessage({ sessionID: SID });
    await expect(chatParams(chatParamsRequest("a"), { options: {} })).resolves.toBeUndefined();
  });

  it("never counts a response that ran a tool call, however many in a row", async () => {
    const { event, chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("a"), { options: {} });

    for (let step = 1; step <= 5; step++) {
      await toolStepWithoutFinish(event, `msg_step_${step}`, "a");
      await expect(chatParams(chatParamsRequest("a"), { options: {} })).resolves.toBeUndefined();
    }
  });

  it("breaks the consecutive count when a tool call ran", async () => {
    const { event, chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("a"), { options: {} });

    await event(cutResponse("msg_1", "a"));
    await event(cutResponse("msg_2", "a"));
    await toolStepWithoutFinish(event, "msg_3", "a");
    await event(cutResponse("msg_4", "a"));
    await event(cutResponse("msg_5", "a"));

    await expect(chatParams(chatParamsRequest("a"), { options: {} })).resolves.toBeUndefined();
  });

  it("still counts a response whose only tool call was rejected as invalid", async () => {
    // The host maps a tool call whose arguments did not parse to a tool named "invalid".
    const { event, chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("a"), { options: {} });

    for (const id of ["msg_1", "msg_2", "msg_3"]) {
      await toolStepWithoutFinish(event, id, "a", "invalid");
    }
    await expect(chatParams(chatParamsRequest("a"), { options: {} })).rejects.toThrow(
      CUT_STREAM_ERROR_MARKER,
    );
  });

  it("does not treat a tool that never ran as progress", async () => {
    const { event, chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("a"), { options: {} });

    for (const id of ["msg_1", "msg_2", "msg_3"]) {
      await event(toolPart(id, "read", "running"));
      await event(cutResponse(id, "a"));
    }
    await expect(chatParams(chatParamsRequest("a"), { options: {} })).rejects.toThrow(
      CUT_STREAM_ERROR_MARKER,
    );
  });

  it("hands the turn to the fallback chain when the host reports the refusal back", async () => {
    const { ctx, event, chatParams } = await buildPlugin();
    await chatParams(chatParamsRequest("a"), { options: {} });

    for (const id of ["msg_1", "msg_2", "msg_3"]) await event(cutResponse(id, "a"));
    const refusal = chatParams(chatParamsRequest("a"), { options: {} });
    await expect(refusal).rejects.toThrow("fake/a ended 3 responses without one");
    const message = await refusal.catch((err: Error) => err.message);

    // OpenCode 1.19.6 publishes the hook error as session.error and goes idle.
    await event({
      event: {
        type: "session.error",
        properties: {
          sessionID: SID,
          error: { name: "UnknownError", data: { message } },
        },
      },
    });

    expect(ctx.client.session.prompt).toHaveBeenCalledTimes(2); // TUI notification + fallback
    expect(ctx.client.session.prompt).toHaveBeenLastCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          model: { providerID: "fake", modelID: "b" },
          agent: "build",
          parts: [expect.objectContaining({ text: "Continue", synthetic: true })],
        }),
      }),
    );
    expect(isModelInCooldown("fake", "a")).toBe(true);
  });
});
