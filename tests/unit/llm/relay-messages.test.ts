/**
 * relayMessages (client.ts): the eval session gateway's path through the
 * seam. The body goes to the adapter as written, the call is recorded on
 * the open run with what the gateway chose to keep of the request, and a
 * model no adapter can relay is refused with the reason.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  relayMessages: vi.fn(),
  recordAgentStep: vi.fn(),
  relayable: true,
}));

vi.mock("../../../src/llm/providers/index.js", () => ({
  getAdapter: () =>
    mocks.relayable
      ? { name: "anthropic", completeWithTools: vi.fn(), relayMessages: mocks.relayMessages }
      : { name: "openai", completeWithTools: vi.fn() },
}));

vi.mock("../../../src/services/trace-service.js", () => ({
  recordAgentStep: mocks.recordAgentStep,
  markRunPrivate: vi.fn(),
  startAgentRun: vi.fn(() => null),
  finishAgentRun: vi.fn(),
}));

import { relayMessages, RelayUnavailableError } from "../../../src/llm/client.js";
import { runWithUsageContext } from "../../../src/llm/usage-context.js";
import type { AgentTrace } from "../../../src/services/trace-service.js";

beforeEach(() => {
  mocks.relayMessages.mockReset();
  mocks.recordAgentStep.mockReset();
  mocks.relayable = true;
});

describe("relayMessages", () => {
  it("sends the body as written and records the call on the open run", async () => {
    mocks.relayMessages.mockResolvedValue({
      body: { id: "msg_1", content: [] },
      usage: { inputTokens: 1, outputTokens: 2 },
      servedModel: "claude-opus-5-5",
    });
    const body = { model: "claude-opus-5-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }], stream: true };
    const trace = { runId: "r1" } as unknown as AgentTrace;
    const out = await runWithUsageContext({ trace }, () =>
      relayMessages({ path: "messages", body, betas: ["b1"], record: { messages: "delta" } })
    );
    expect(out.body).toEqual({ id: "msg_1", content: [] });
    expect(mocks.relayMessages).toHaveBeenCalledWith(expect.objectContaining({ body, betas: ["b1"], path: "messages" }));
    expect(mocks.recordAgentStep).toHaveBeenCalledWith(
      trace,
      "completion",
      expect.objectContaining({ relayed: true, request: { messages: "delta" }, response: { id: "msg_1", content: [] } })
    );
  });

  it("records nothing for a token count", async () => {
    mocks.relayMessages.mockResolvedValue({ body: { input_tokens: 3 }, usage: null, servedModel: null });
    const trace = { runId: "r1" } as unknown as AgentTrace;
    await runWithUsageContext({ trace }, () =>
      relayMessages({ path: "count_tokens", body: { model: "claude-opus-5-5", messages: [] }, betas: [] })
    );
    expect(mocks.recordAgentStep).not.toHaveBeenCalled();
  });

  it("refuses a model whose provider cannot relay", async () => {
    mocks.relayable = false;
    await expect(relayMessages({ path: "messages", body: { model: "openai/gpt-6" }, betas: [] })).rejects.toBeInstanceOf(
      RelayUnavailableError
    );
  });
});
