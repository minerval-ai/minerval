/**
 * The eval session gateway (docs/eval-sessions.md, "The gateway"): it relays
 * only for a live session's token, refuses once the budget is spent, passes
 * a streamed response on event by event, and keeps on the run log only what
 * is new in each request.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { RequestDeltas, startGateway, type Gateway, type GatewaySession } from "../../../src/services/eval-gateway.js";

let gateway: Gateway | null = null;
afterEach(async () => {
  await gateway?.close();
  gateway = null;
});

function session(over: Partial<GatewaySession> = {}, spent = 0, ceiling = 1_000_000): GatewaySession {
  return {
    id: "s1",
    start: async () => ({ brief: "measure the matcher" }),
    spend: () => ({ spentMicroUsd: spent, ceilingMicroUsd: ceiling, hostingMicroUsd: 0 }),
    relay: async (input) => {
      if (input.onEvent) {
        input.onEvent({ type: "message_start", data: { type: "message_start" } });
        input.onEvent({ type: "message_stop", data: { type: "message_stop" } });
      }
      return { body: { id: "msg_1", content: [{ type: "text", text: "ok" }] }, usage: null, servedModel: "claude-opus-5-5" };
    },
    checkout: async () => new Response("tarball"),
    result: async () => {},
    graph: {
      definitions: [{ name: "get_claim", description: "Read a claim.", input_schema: { type: "object", properties: { claim_id: { type: "string" } } } }],
      call: async (name, input) => JSON.stringify({ success: true, name, input }),
    },
    ...over,
  };
}

async function up(s: GatewaySession, token = "evs_tok"): Promise<string> {
  gateway = startGateway(0, () => {});
  gateway.register(token, s);
  await new Promise((r) => gateway!.server.once("listening", r));
  return `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
}

describe("the gateway", () => {
  it("refuses a token that names no live session", async () => {
    const base = await up(session());
    const res = await fetch(`${base}/v1/messages`, { method: "POST", headers: { "x-api-key": "other" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("authentication_error");
  });

  it("relays a call for the session's token, as x-api-key or bearer", async () => {
    const base = await up(session());
    for (const headers of [{ "x-api-key": "evs_tok" }, { authorization: "Bearer evs_tok" }]) {
      const res = await fetch(`${base}/v1/messages?beta=true`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "claude-opus-5-5", messages: [], max_tokens: 10 }),
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { id: string }).id).toBe("msg_1");
    }
  });

  it("refuses once the budget is spent, saying so in the Messages API's own shape", async () => {
    const base = await up(session({}, 1_000_000, 1_000_000));
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "evs_tok" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [] }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { type: string; error: { message: string } };
    expect(body.type).toBe("error");
    expect(body.error.message).toMatch(/budget is spent/);
  });

  it("passes a streamed response on as server-sent events", async () => {
    const base = await up(session());
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "evs_tok" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [], stream: true }),
    });
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const text = await res.text();
    expect(text).toContain("event: message_start\n");
    expect(text).toContain("event: message_stop\n");
  });

  it("passes on the provider's error with its status", async () => {
    const failing = session({
      relay: async () => {
        throw new Anthropic.APIError(529, { type: "error", error: { type: "overloaded_error", message: "overloaded" } }, "overloaded", new Headers());
      },
    });
    const base = await up(failing);
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "evs_tok" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [] }),
    });
    expect(res.status).toBe(529);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("overloaded_error");
  });

  it("tells the session nothing of a fault of the worker's but that the call failed", async () => {
    const base = await up(session({ relay: async () => { throw new Error("connection to db at 10.0.0.5 refused"); } }));
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": "evs_tok" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [] }),
    });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("10.0.0.5");
  });

  it("answers the runner: the session, its spend, its result", async () => {
    let handed: unknown = null;
    const base = await up(session({ result: async (p) => void (handed = p) }, 250_000, 1_000_000));
    const auth = { authorization: "Bearer evs_tok" };
    expect(await (await fetch(`${base}/session`, { headers: auth })).json()).toEqual({ brief: "measure the matcher" });
    expect(await (await fetch(`${base}/session/spend`, { headers: auth })).json()).toMatchObject({ remaining_micro_usd: 750_000 });
    await fetch(`${base}/session/result`, { method: "POST", headers: auth, body: JSON.stringify({ report: { outcome: "x" } }) });
    expect(handed).toEqual({ report: { outcome: "x" } });
  });

  it("serves the session its graph tools over MCP, for its token alone", async () => {
    const calls: string[] = [];
    const base = await up(
      session({
        graph: {
          definitions: [{ name: "get_claim", description: "Read a claim.", input_schema: { type: "object", properties: { claim_id: { type: "string" } } } }],
          call: async (name, input) => {
            calls.push(`${name}:${JSON.stringify(input)}`);
            return JSON.stringify({ success: true, claim: { id: input.claim_id } });
          },
        },
      })
    );
    const mcp = (token: string, body: unknown) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(body),
      });
    expect((await mcp("other", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    const listed = (await (await mcp("evs_tok", { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(listed.result.tools.map((t) => t.name)).toEqual(["get_claim"]);
    const called = (await (
      await mcp("evs_tok", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_claim", arguments: { claim_id: "c1" } } })
    ).json()) as { result: { content: { text: string }[] } };
    expect(JSON.parse(called.result.content[0]!.text)).toMatchObject({ claim: { id: "c1" } });
    expect(calls).toEqual(['get_claim:{"claim_id":"c1"}']);
  });

  it("refuses a session once it is unregistered", async () => {
    const base = await up(session());
    gateway!.unregister("evs_tok");
    const res = await fetch(`${base}/session/spend`, { headers: { authorization: "Bearer evs_tok" } });
    expect(res.status).toBe(401);
  });
});

describe("what a relayed request leaves on the run log", () => {
  it("keeps the system and the tool names on a conversation's first call, and only new messages after", () => {
    const deltas = new RequestDeltas();
    const m = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));
    const first = deltas.record({ model: "x", system: "sys", tools: [{ name: "Bash" }], messages: m(1) });
    expect(first).toMatchObject({ from: 0, system: "sys", tools: ["Bash"] });
    expect(first.messages).toHaveLength(1);
    const second = deltas.record({ model: "x", system: "sys", tools: [{ name: "Bash" }], messages: m(3) });
    expect(second).toMatchObject({ from: 1 });
    expect(second.system).toBeUndefined();
    expect(second.messages).toHaveLength(2);
  });

  it("keeps a conversation whole again once it shrinks", () => {
    const deltas = new RequestDeltas();
    const m = (n: number) => Array.from({ length: n }, (_, i) => ({ role: "user", content: `m${i}` }));
    deltas.record({ system: "s", messages: m(5) });
    const shrunk = deltas.record({ system: "s", messages: m(2) });
    expect(shrunk.from).toBe(0);
    expect(shrunk.messages).toHaveLength(2);
  });

  it("tells conversations apart by their system prompt and first message", () => {
    const deltas = new RequestDeltas();
    deltas.record({ system: "a", messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }] });
    const other = deltas.record({ system: "b", messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }] });
    expect(other.from).toBe(0);
  });
});
