import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";

// Mock the transport, not the SDK — see openai-adapter.test.ts.
const fetchMock = vi.fn();
const meterLlmUsage = vi.fn();

vi.mock("../../../../src/config.js", () => ({
  loadConfig: () => ({
    llmRequestTimeoutMs: 180_000, llmLongRunTimeoutMs: 3_600_000, llmMaxRetries: 4,
    openaiApiKey: "",
    anthropicApiKey: "",
    openrouterApiKey: "test-openrouter-key",
    openrouterBaseUrl: "https://openrouter.ai/api/v1",
    publicWebBaseUrl: "https://minerval.ai",
  }),
}));

vi.mock("../../../../src/services/usage-service.js", () => ({
  meterLlmUsage: (...args: unknown[]) => meterLlmUsage(...args),
}));

vi.mock("../../../../src/llm/budget-tracker.js", () => ({
  checkBudget: vi.fn(),
  recordUsage: vi.fn(),
}));

import {
  openrouterAdapter,
  openrouterWebSearch,
  resetOpenRouterClient,
} from "../../../../src/llm/providers/openrouter.js";
import { OPENROUTER_MODELS } from "../../../../src/llm/models.js";

const MODEL = "qwen/qwen3-235b-a22b";

function respondWith(body: unknown): void {
  fetchMock.mockImplementation(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
  );
}

function sentBody(call = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[call]![1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

function sentHeaders(call = 0): Record<string, string> {
  const init = fetchMock.mock.calls[call]![1] as { headers: Record<string, string> };
  const headers = init.headers;
  // Node's fetch init headers may be a plain object or a Headers instance.
  return headers instanceof Headers
    ? Object.fromEntries(headers.entries())
    : Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
      );
}

function completion(overrides: Record<string, unknown> = {}) {
  return {
    id: "gen_1",
    model: MODEL,
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content: "hello", refusal: null },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    ...overrides,
  };
}

const messages: Anthropic.MessageParam[] = [{ role: "user", content: "hi" }];

const schema = {
  type: "object",
  properties: { verdict: { type: "string" } },
  required: ["verdict"],
  additionalProperties: false,
};

function respondToolCall(args: string, overrides: Record<string, unknown> = {}) {
  return completion({
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          refusal: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "respond", arguments: args } },
          ],
        },
      },
    ],
    ...overrides,
  });
}

beforeEach(() => {
  resetOpenRouterClient();
  meterLlmUsage.mockReset();
  fetchMock.mockReset();
  respondWith(completion());
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openrouter adapter — request construction", () => {
  it("targets the OpenRouter base URL with attribution headers", async () => {
    await openrouterAdapter.complete({ messages, model: MODEL, maxTokens: 128 });

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      "https://openrouter.ai/api/v1/chat/completions"
    );
    const headers = sentHeaders();
    expect(headers["http-referer"]).toBe("https://minerval.ai");
    expect(headers["x-title"]).toBe("Minerval");
  });

  it("asks for the usage block so cost and cached tokens come back", async () => {
    await openrouterAdapter.complete({ messages, model: MODEL, maxTokens: 128 });
    expect(sentBody().usage).toEqual({ include: true });
    expect(sentBody().max_tokens).toBe(128);
  });

  it("only sends temperature when a caller explicitly asked for one", async () => {
    await openrouterAdapter.complete({ messages, model: MODEL, maxTokens: 128 });
    expect(sentBody()).not.toHaveProperty("temperature");

    fetchMock.mockClear();
    await openrouterAdapter.complete({
      messages,
      model: MODEL,
      maxTokens: 128,
      temperature: 0.5,
    });
    expect(sentBody().temperature).toBe(0.5);
  });

  it("rejects Anthropic server tools", async () => {
    const serverTool = {
      type: "web_search_20260209",
      name: "web_search",
    } as unknown as Anthropic.Messages.ToolUnion;

    await expect(
      openrouterAdapter.completeWithTools({
        messages,
        model: MODEL,
        maxTokens: 128,
        tools: [serverTool],
      })
    ).rejects.toThrow(/Anthropic-only/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("openrouter adapter — structured outputs", () => {
  it("forces the respond tool call rather than a json_schema response format", async () => {
    respondWith(respondToolCall('{"verdict":"supported"}'));

    const result = await openrouterAdapter.completeStructured<{ verdict: string }>({
      messages,
      schema,
      schemaName: "ClaimVerdict",
      model: MODEL,
      maxTokens: 256,
    });

    expect(result).toEqual({ verdict: "supported" });
    const body = sentBody();
    expect(body).not.toHaveProperty("response_format");
    expect(body.tool_choice).toEqual({ type: "function", function: { name: "respond" } });
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "respond",
          description: "Provide the response as a ClaimVerdict",
          parameters: schema,
        },
      },
    ]);
  });

  it("retries malformed tool-call arguments, then names the model", async () => {
    respondWith(respondToolCall("{not json"));

    await expect(
      openrouterAdapter.completeStructured({
        messages,
        schema,
        schemaName: "ClaimVerdict",
        model: MODEL,
        maxTokens: 256,
      })
    ).rejects.toThrow(/"ClaimVerdict" in 3 attempts \(last: tool-call arguments were not valid JSON\)/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("recovers when a later attempt returns the forced call", async () => {
    let n = 0;
    fetchMock.mockImplementation(async () => {
      n++;
      return new Response(
        JSON.stringify(n === 1 ? completion() : respondToolCall('{"verdict":"supported"}')),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });
    const out = await openrouterAdapter.completeStructured<{ verdict: string }>({
      messages,
      schema,
      schemaName: "ClaimVerdict",
      model: MODEL,
      maxTokens: 256,
    });
    expect(out.verdict).toBe("supported");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a truncation: that is the caller's max_tokens to raise", async () => {
    respondWith(completion({ choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "…", refusal: null } }] }));
    await expect(
      openrouterAdapter.completeStructured({ messages, schema, schemaName: "ClaimVerdict", model: MODEL, maxTokens: 256 })
    ).rejects.toThrow(/truncated at max_tokens/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("names the model when it returns no tool call at all", async () => {
    respondWith(completion());

    await expect(
      openrouterAdapter.completeStructured({
        messages,
        schema,
        schemaName: "ClaimVerdict",
        model: MODEL,
        maxTokens: 256,
      })
    ).rejects.toThrow(
      /OpenRouter model "qwen\/qwen3-235b-a22b" did not return a usable forced "respond" tool call/
    );
  });
});

describe("openrouter adapter — metering", () => {
  it("passes the provider-reported cost through as an override", async () => {
    respondWith(
      completion({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 200,
          total_tokens: 1200,
          prompt_tokens_details: { cached_tokens: 400 },
          cost: 0.001234,
        },
      })
    );

    await openrouterAdapter.complete({ messages, model: MODEL, maxTokens: 128 });

    expect(meterLlmUsage).toHaveBeenCalledWith({
      provider: "openrouter",
      model: MODEL,
      inputTokens: 600,
      outputTokens: 200,
      cacheReadTokens: 400,
      cacheCreationTokens: 0,
      providerCostMicroUsd: 1234,
    });
  });

  it("omits the override when the response carries no cost", async () => {
    await openrouterAdapter.complete({ messages, model: MODEL, maxTokens: 128 });
    expect(meterLlmUsage.mock.calls[0]![0]).toMatchObject({
      provider: "openrouter",
      providerCostMicroUsd: undefined,
    });
  });
});

describe("openrouter adapter — configuration", () => {
  it("fails with a config error, not a 401, when no key is set", async () => {
    vi.resetModules();
    vi.doMock("../../../../src/config.js", () => ({
      loadConfig: () => ({ openrouterApiKey: "", publicWebBaseUrl: "https://minerval.ai", llmRequestTimeoutMs: 180_000, llmLongRunTimeoutMs: 3_600_000, llmMaxRetries: 4 }),
    }));
    const mod = await import("../../../../src/llm/providers/openrouter.js");
    mod.resetOpenRouterClient();

    await expect(
      mod.openrouterAdapter.complete({ messages, model: MODEL, maxTokens: 64 })
    ).rejects.toThrow(/OPENROUTER_API_KEY is not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.doUnmock("../../../../src/config.js");
    vi.resetModules();
  });
});

describe("openrouter adapter — system blocks", () => {
  it("joins a system array into one leading system message", async () => {
    respondWith(completion());
    await openrouterAdapter.complete({
      messages,
      model: MODEL,
      maxTokens: 64,
      system: ["constitution and role", "domain skill"],
    });
    const sent = sentBody().messages as Array<{ role: string; content: string }>;
    expect(sent[0]).toEqual({
      role: "system",
      content: "constitution and role\n\ndomain skill",
    });
    expect(sent.filter((m) => m.role === "system")).toHaveLength(1);
    expect(sent[1]).toEqual({ role: "user", content: "hi" });
  });

  it("ignores effort, which is Anthropic-only", async () => {
    respondWith(completion());
    await openrouterAdapter.complete({ messages, model: MODEL, maxTokens: 64, effort: "max" });
    expect(sentBody()).not.toHaveProperty("effort");
    expect(sentBody()).not.toHaveProperty("output_config");
  });
});

describe("openrouter adapter — upstream errors", () => {
  it("retries a 200 whose choice carries finish_reason error, and bills the failed attempt", async () => {
    const failed = completion({
      choices: [
        {
          index: 0,
          finish_reason: "error",
          message: { role: "assistant", content: "", refusal: null },
          error: { message: "upstream host reset the stream", code: 502 },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
    });
    let n = 0;
    fetchMock.mockImplementation(async () => {
      n++;
      return new Response(JSON.stringify(n === 1 ? failed : completion()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await openrouterAdapter.complete({ messages, model: MODEL, maxTokens: 128 });
    expect(result.content).toBe("hello");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Both attempts metered: the failed one produced (and billed) tokens too.
    expect(meterLlmUsage).toHaveBeenCalledTimes(2);
  });
});

describe("openrouter web search", () => {
  it("runs one cheap-tier completion with the web plugin and returns the citation annotations, metered", async () => {
    respondWith(
      completion({
        model: OPENROUTER_MODELS.flash,
        choices: [
          {
            index: 0,
            finish_reason: "length",
            message: {
              role: "assistant",
              content: "",
              refusal: null,
              annotations: [
                {
                  type: "url_citation",
                  url_citation: { url: "https://doi.org/10.1126/science.adu5488", title: "Retraction", content: "x".repeat(2000) },
                },
                { type: "url_citation", url_citation: { url: "https://physicsworld.com/a", content: "no title" } },
                { type: "file_citation", url_citation: { url: "https://ignored.example" } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 2500, completion_tokens: 1, total_tokens: 2501, cost: 0.0073 },
      })
    );
    const hits = await openrouterWebSearch("arsenic life retraction", 8);
    expect(hits).toEqual([
      { url: "https://doi.org/10.1126/science.adu5488", title: "Retraction", excerpt: "x".repeat(1500) },
      { url: "https://physicsworld.com/a", title: "", excerpt: "no title" },
    ]);
    const body = sentBody();
    expect(body.model).toBe(OPENROUTER_MODELS.flash);
    expect(body.max_tokens).toBe(1);
    expect(body.plugins).toEqual([{ id: "web", engine: "exa", max_results: 8 }]);
    expect(body.messages).toEqual([{ role: "user", content: "arsenic life retraction" }]);
    expect(body.provider).toEqual({ data_collection: "deny" });
    expect(meterLlmUsage).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openrouter", providerCostMicroUsd: 7300 })
    );
  });

  it("throws on an upstream error instead of returning an empty result", async () => {
    respondWith(
      completion({
        choices: [{ index: 0, finish_reason: "error", error: { message: "Provider returned error" }, message: { role: "assistant", content: null } }],
      })
    );
    await expect(openrouterWebSearch("q", 5)).rejects.toThrow(/web search failed/);
  });
});

describe("openrouterAdapter.relayOpenAiDialect (the eval session gateway's path)", () => {
  it("sends the copy's request as written, but only to hosts that do not train on it, with usage reported", async () => {
    const out = await openrouterAdapter.relayOpenAiDialect!({
      path: "chat/completions",
      body: { model: MODEL, messages: [{ role: "user", content: "hi" }], provider: { data_collection: "allow", sort: "throughput" } },
    });
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sentBody()).toMatchObject({
      model: MODEL,
      provider: { data_collection: "deny", sort: "throughput" },
      usage: { include: true },
    });
    expect(out.usage).toMatchObject({ inputTokens: expect.any(Number) });
    expect(meterLlmUsage).toHaveBeenCalledWith(expect.objectContaining({ provider: "openrouter" }));
  });

  it("relays Chat Completions only", async () => {
    await expect(openrouterAdapter.relayOpenAiDialect!({ path: "responses", body: { model: MODEL } })).rejects.toThrow(
      /relayed on \/v1\/chat\/completions/
    );
  });
});
