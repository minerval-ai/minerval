/**
 * The Anthropic adapter's relay (providers/anthropic.ts), against a local
 * server that speaks the Messages API: a streamed request's events are
 * passed on in order and the assembled message comes back with its usage;
 * a plain request comes back as sent; a token count is passed through; and
 * the beta ids the client sent reach the provider.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("../../../src/services/usage-service.js", () => ({
  meterLlmUsage: vi.fn(async () => {}),
  meterExternalUsage: vi.fn(async () => {}),
}));

const seen: { path: string; beta: string | undefined; body: Record<string, unknown> }[] = [];
let server: Server;

const message = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content: [{ type: "text", text: "hello" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      seen.push({ path: req.url ?? "", beta: req.headers["anthropic-beta"] as string | undefined, body });
      if (req.url?.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 42 }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        send("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } });
        send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } });
        send("content_block_stop", { type: "content_block_stop", index: 0 });
        send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } });
        send("message_stop", { type: "message_stop" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(message));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = "test-key";
});

afterAll(async () => {
  delete process.env.ANTHROPIC_BASE_URL;
  await new Promise((r) => server.close(r));
});

describe("the Anthropic adapter's relay", () => {
  it("passes a streamed response on event by event and returns the assembled message", async () => {
    const { anthropicAdapter, resetAnthropicClient } = await import("../../../src/llm/providers/anthropic.js");
    resetAnthropicClient();
    const events: string[] = [];
    const out = await anthropicAdapter.relayMessages!({
      path: "messages",
      body: { model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }], stream: true },
      betas: ["interleaved-thinking-2025-05-14"],
      onEvent: (e) => events.push(e.type),
    });
    expect(events).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect((out.body.content as { text: string }[])[0]!.text).toBe("hello");
    expect(out.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
    expect(out.servedModel).toBe("claude-opus-5-5");
    const last = seen[seen.length - 1]!;
    expect(last.beta).toContain("interleaved-thinking-2025-05-14");
    expect(last.body.stream).toBe(true);
  });

  it("returns a plain response as the provider sent it", async () => {
    const { anthropicAdapter } = await import("../../../src/llm/providers/anthropic.js");
    const out = await anthropicAdapter.relayMessages!({
      path: "messages",
      body: { model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] },
      betas: [],
    });
    expect(out.body.id).toBe("msg_1");
    expect(out.usage).toMatchObject({ inputTokens: 7, outputTokens: 3 });
  });

  it("passes a token count through, costing nothing", async () => {
    const { anthropicAdapter } = await import("../../../src/llm/providers/anthropic.js");
    const out = await anthropicAdapter.relayMessages!({
      path: "count_tokens",
      body: { model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] },
      betas: [],
    });
    expect(out.body).toEqual({ input_tokens: 42 });
    expect(out.usage).toBeNull();
  });
});
