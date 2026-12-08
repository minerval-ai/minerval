/**
 * relayOpenAiDialect (client.ts): the gateway's path for the copy of
 * Minerval a session runs to call its other providers. The request's model
 * must route to the provider the gateway's path names; an endpoint's model
 * is recorded under the id a deployment would configure; the call is
 * recorded on the open run.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  relay: vi.fn(),
  recordAgentStep: vi.fn(),
  adapterFor: vi.fn(),
}));

vi.mock("../../../src/llm/providers/index.js", () => ({
  getAdapter: (model: string) => mocks.adapterFor(model),
}));

vi.mock("../../../src/services/trace-service.js", () => ({
  recordAgentStep: mocks.recordAgentStep,
  markRunPrivate: vi.fn(),
  startAgentRun: vi.fn(() => null),
  finishAgentRun: vi.fn(),
}));

import { relayOpenAiDialect, RelayUnavailableError } from "../../../src/llm/client.js";
import { runWithUsageContext } from "../../../src/llm/usage-context.js";
import type { AgentTrace } from "../../../src/services/trace-service.js";

beforeEach(() => {
  mocks.relay.mockReset();
  mocks.recordAgentStep.mockReset();
  mocks.adapterFor.mockReset();
  mocks.adapterFor.mockImplementation((model: string) => ({ name: model, completeWithTools: vi.fn(), relayOpenAiDialect: mocks.relay }));
  mocks.relay.mockResolvedValue({ body: { id: "r" }, usage: { inputTokens: 1, outputTokens: 1 }, servedModel: "m" });
});

describe("relayOpenAiDialect", () => {
  it("relays an OpenAI model on OpenAI's path and records the call on the open run", async () => {
    const trace = { runId: "r1" } as unknown as AgentTrace;
    const body = { model: "gpt-6-luna", input: "hi" };
    await runWithUsageContext({ trace }, () => relayOpenAiDialect({ provider: { kind: "openai" }, path: "responses", body }));
    expect(mocks.adapterFor).toHaveBeenCalledWith("gpt-6-luna");
    expect(mocks.relay).toHaveBeenCalledWith({ path: "responses", body });
    expect(mocks.recordAgentStep).toHaveBeenCalledWith(trace, "completion", expect.objectContaining({ relayed: true, model: "gpt-6-luna" }));
  });

  it("names an endpoint's model as a deployment configures it", async () => {
    await relayOpenAiDialect({
      provider: { kind: "endpoint", name: "local" },
      path: "chat/completions",
      body: { model: "meta-llama/Llama-3.3-70B-Instruct", messages: [] },
    });
    expect(mocks.adapterFor).toHaveBeenCalledWith("endpoint:local/meta-llama/Llama-3.3-70B-Instruct");
  });

  it("refuses a model that routes to another provider than the path names", async () => {
    const err = await relayOpenAiDialect({ provider: { kind: "openai" }, path: "responses", body: { model: "qwen/qwen3-235b-a22b" } }).catch(
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(RelayUnavailableError);
    expect((err as Error).message).toMatch(/routes to openrouter/);
    await expect(
      relayOpenAiDialect({ provider: { kind: "openrouter" }, path: "chat/completions", body: { model: "claude-opus-5-5" } })
    ).rejects.toBeInstanceOf(RelayUnavailableError);
    expect(mocks.relay).not.toHaveBeenCalled();
  });

  it("refuses where the adapter does not relay", async () => {
    mocks.adapterFor.mockImplementation((model: string) => ({ name: model, completeWithTools: vi.fn() }));
    await expect(relayOpenAiDialect({ provider: { kind: "openai" }, path: "responses", body: { model: "gpt-6-luna" } })).rejects.toBeInstanceOf(
      RelayUnavailableError
    );
  });
});
