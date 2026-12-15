/**
 * The eval session gateway (docs/eval-sessions.md, "The gateway"): it relays
 * only for a live session's token, refuses once the budget is spent, passes
 * a streamed response on event by event, and keeps on the run log only what
 * is new in each request.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import {
  openAiDialectRoute,
  proxyToken,
  RequestDeltas,
  startGateway,
  tunnelTarget,
  type Gateway,
  type GatewaySession,
} from "../../../src/services/session-gateway.js";

let gateway: Gateway | null = null;
afterEach(async () => {
  await gateway?.close();
  gateway = null;
});

function session(over: Partial<GatewaySession> = {}, spent = 0, ceiling = 1_000_000): GatewaySession {
  return {
    id: "s1",
    noun: "eval session",
    start: async () => ({ brief: "measure the matcher" }),
    spend: () => ({ spentMicroUsd: spent, ceilingMicroUsd: ceiling, hostingMicroUsd: 0 }),
    relay: async (input) => {
      if (input.onEvent) {
        input.onEvent({ type: "message_start", data: { type: "message_start" } });
        input.onEvent({ type: "message_stop", data: { type: "message_stop" } });
      }
      return { body: { id: "msg_1", content: [{ type: "text", text: "ok" }] }, usage: null, servedModel: "claude-opus-5-5" };
    },
    relayOpenAiDialect: async (input) => ({
      body: { id: "resp_1", object: input.path === "responses" ? "response" : "chat.completion", provider: input.provider, model: input.body.model },
      usage: { inputTokens: 1, outputTokens: 1 },
      servedModel: String(input.body.model),
    }),
    embed: async (texts) => ({ vectors: texts.map((_, i) => [i, 0.5]), tokens: texts.length * 3 }),
    services: {},
    data: null,
    migrations: () => ({ "0000_start.sql": "CREATE TABLE claims ();", "meta/_journal.json": "{}" }),
    checkout: async () => new Response("tarball"),
    result: async () => {},
    egress: { mode: "open", hosts: async () => [], probed: () => {}, note: () => {} },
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

  it("relays the copy's OpenAI, OpenRouter and endpoint calls, each on the API its adapter speaks", async () => {
    const seen: Array<{ provider: unknown; path: string; model: unknown }> = [];
    const base = await up(
      session({
        relayOpenAiDialect: async (input) => {
          seen.push({ provider: input.provider, path: input.path, model: input.body.model });
          return { body: { id: "x", model: input.body.model, choices: [], output: [] }, usage: null, servedModel: null };
        },
      })
    );
    const openai = new OpenAI({ apiKey: "evs_tok", baseURL: `${base}/openai/v1`, maxRetries: 0 });
    await openai.responses.create({ model: "gpt-6-luna", input: "hi" });
    const openrouter = new OpenAI({ apiKey: "evs_tok", baseURL: `${base}/openrouter/v1`, maxRetries: 0 });
    await openrouter.chat.completions.create({ model: "qwen/qwen3-235b-a22b", messages: [{ role: "user", content: "hi" }] });
    const local = new OpenAI({ apiKey: "evs_tok", baseURL: `${base}/endpoints/local/v1`, maxRetries: 0 });
    await local.chat.completions.create({ model: "meta-llama/Llama-3.3-70B-Instruct", messages: [{ role: "user", content: "hi" }] });
    expect(seen).toEqual([
      { provider: { kind: "openai" }, path: "responses", model: "gpt-6-luna" },
      { provider: { kind: "openrouter" }, path: "chat/completions", model: "qwen/qwen3-235b-a22b" },
      { provider: { kind: "endpoint", name: "local" }, path: "chat/completions", model: "meta-llama/Llama-3.3-70B-Instruct" },
    ]);
  });

  it("names the routes it relays", async () => {
    expect(openAiDialectRoute("/openai/v1/chat/completions")).toBeNull();
    expect(openAiDialectRoute("/endpoints/Bad Name/v1/chat/completions")).toBeNull();
    const base = await up(session());
    const res = await fetch(`${base}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer evs_tok", "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).toMatch(/POST \/openai\/v1\/responses/);
    expect(text).toMatch(/POST \/openai\/v1\/embeddings/);
  });

  it("embeds for the copy with the deployment's embedding model, in OpenAI's shape, and refuses any other", async () => {
    const seen: string[][] = [];
    const base = await up(
      session({
        embed: async (texts) => {
          seen.push(texts);
          return { vectors: texts.map((_, i) => [i, 0.5]), tokens: 7 };
        },
      })
    );
    const openai = new OpenAI({ apiKey: "evs_tok", baseURL: `${base}/openai/v1`, maxRetries: 0 });
    // As embedding-service.ts asks: no encoding named, so the SDK asks for base64 and decodes it.
    const out = await openai.embeddings.create({ model: "text-embedding-3-small", input: ["a", "b"], dimensions: 1536 });
    expect(seen).toEqual([["a", "b"]]);
    expect(out.data.map((d) => Array.from(d.embedding))).toEqual([
      [0, 0.5],
      [1, 0.5],
    ]);
    const floats = await openai.embeddings.create({ model: "text-embedding-3-small", input: "a", encoding_format: "float" });
    expect(floats.data[0]!.embedding).toEqual([0, 0.5]);
    expect(out.usage.prompt_tokens).toBe(7);

    const other = await openai.embeddings.create({ model: "text-embedding-3-large", input: "x", encoding_format: "float" }).catch((e: unknown) => e);
    expect((other as InstanceType<typeof OpenAI.APIError>).status).toBe(400);
    expect((other as Error).message).toMatch(/text-embedding-3-small at 1536 dimensions only/);
    expect(seen).toEqual([["a", "b"], ["a"]]);
  });

  it("passes on an OpenAI-dialect provider's error with its status, in OpenAI's shape", async () => {
    const base = await up(
      session({
        relayOpenAiDialect: async () => {
          throw new OpenAI.APIError(429, { message: "slow down", type: "rate_limit_exceeded" }, "slow down", new Headers());
        },
      })
    );
    const openrouter = new OpenAI({ apiKey: "evs_tok", baseURL: `${base}/openrouter/v1`, maxRetries: 0 });
    const err = await openrouter.chat.completions.create({ model: "qwen/qwen3-235b-a22b", messages: [] }).catch((e: unknown) => e);
    expect((err as InstanceType<typeof OpenAI.APIError>).status).toBe(429);
    expect((err as Error).message).toMatch(/slow down/);
  });

  it("relays no OpenAI-dialect call once the budget is spent", async () => {
    const base = await up(session({}, 1_000_000, 1_000_000));
    const res = await fetch(`${base}/openai/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer evs_tok" },
      body: JSON.stringify({ model: "gpt-6-luna", input: "hi" }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/budget is spent/);
  });

  it("refuses a session once it is unregistered", async () => {
    const base = await up(session());
    gateway!.unregister("evs_tok");
    const res = await fetch(`${base}/session/spend`, { headers: { authorization: "Bearer evs_tok" } });
    expect(res.status).toBe(401);
  });
});

/** A session held to the list, with what it was told of its probe and its tunnels. */
function held(hosts: string[] | "any" = ["registry.npmjs.org"]) {
  const seen = { probes: [] as Array<{ confined: boolean; reached: string[] }>, tunnels: [] as Array<[string, boolean]> };
  const s = session({
    egress: {
      mode: "allowlist",
      hosts: async () => hosts,
      probed: (r) => void seen.probes.push(r),
      note: (host, opened) => void seen.tunnels.push([host, opened]),
    },
  });
  return { s, seen };
}

/** Ask the gateway for a tunnel, as a client behind HTTPS_PROXY does; the status line it answered. */
function connectThrough(base: string, target: string, token: string | null): Promise<number> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({
      host: hostname,
      port,
      method: "CONNECT",
      path: target,
      headers: token ? { "proxy-authorization": `Basic ${Buffer.from(`session:${token}`).toString("base64")}` } : {},
    });
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the routes for a model under test", () => {
  const call = (base: string, path: string) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "x-api-key": "evs_tok" },
      body: JSON.stringify({ model: "claude-haiku-5-5", messages: [], max_tokens: 10 }),
    });

  it("are not served to a session whose session kind offers none", async () => {
    const base = await up(session());
    const res = await call(base, "/test/v1/messages");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("no routes for a model under test");
  });

  it("are held with the session kind's reason while it refuses, and relayed as calls under test once it does not", async () => {
    let refusal: string | null = "Pre-register first.";
    const seen: Array<{ path: string; underTest?: boolean }> = [];
    const base = await up(
      session({
        underTest: { refusal: () => refusal },
        relay: async (input) => {
          seen.push({ path: input.path, underTest: input.underTest });
          return { body: { id: "msg_1", content: [] }, usage: null, servedModel: "claude-haiku-5-5" };
        },
        relayOpenAiDialect: async (input) => {
          seen.push({ path: input.path, underTest: input.underTest });
          return { body: { id: "resp_1" }, usage: null, servedModel: String(input.body.model) };
        },
      })
    );
    const held = await call(base, "/test/v1/messages");
    expect(held.status).toBe(403);
    expect(((await held.json()) as { error: { message: string } }).error.message).toBe("Pre-register first.");
    // The session's own calls are never held.
    expect((await call(base, "/v1/messages")).status).toBe(200);

    refusal = null;
    expect((await call(base, "/test/v1/messages")).status).toBe(200);
    expect((await call(base, "/test/openai/v1/responses")).status).toBe(200);
    expect(seen).toEqual([
      { path: "messages", underTest: false },
      { path: "messages", underTest: true },
      { path: "responses", underTest: true },
    ]);
  });

  it("carry no other route: the runner's, the checkout and the services are on the ordinary routes alone", async () => {
    const base = await up(session({ underTest: { refusal: () => null } }));
    for (const path of ["/test/session", "/test/session/checkout", "/test/openai/v1/embeddings"]) {
      const res = await fetch(`${base}${path}`, { method: path.endsWith("embeddings") ? "POST" : "GET", headers: { "x-api-key": "evs_tok" }, body: path.endsWith("embeddings") ? "{}" : undefined });
      expect(res.status, path).toBe(404);
    }
  });
});

describe("a session kind's own routes", () => {
  it("are served with the JSON body, and answered as the session kind answers", async () => {
    const bodies: unknown[] = [];
    const base = await up(
      session({
        routes: {
          "/session/preregistration": async (body) => {
            bodies.push(body);
            return body.plan ? { status: 200, body: { n: 1 } } : { status: 400, body: { error: "A plan is needed." } };
          },
        },
      })
    );
    const post = (body: unknown) =>
      fetch(`${base}/session/preregistration`, { method: "POST", headers: { "x-api-key": "evs_tok" }, body: JSON.stringify(body) });
    const ok = await post({ plan: "Run it." });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ n: 1 });
    const refused = await post({});
    expect(refused.status).toBe(400);
    expect(bodies).toEqual([{ plan: "Run it." }, {}]);
  });

  it("are held until a session held to the list shows it is confined", async () => {
    const base = await up(
      session({
        egress: { mode: "allowlist", hosts: async () => [], probed: () => {}, note: () => {} },
        routes: { "/session/preregistration": async () => ({ status: 200, body: { n: 1 } }) },
      })
    );
    const res = await fetch(`${base}/session/preregistration`, { method: "POST", headers: { "x-api-key": "evs_tok" }, body: "{}" });
    expect(res.status).toBe(403);
  });
});

describe("the deployment's outside services", () => {
  it("sends the copy's call on with the deployment's credential, in place of the session's token, and charges it", async () => {
    const seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: string }> = [];
    const upstream = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ check_id: "c1", status: "done", resource: { wall_ms: 1200 }, pin_id: "p1" }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const at = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/base`;
    const charged: Array<[string, unknown]> = [];
    const answered: unknown[] = [];
    try {
      const base = await up(
        session({
          services: {
            lean: {
              baseUrl: at,
              headers: { authorization: "Bearer deployment-secret" },
              clear: async () => {},
              meterRequest: async (path, body) => void charged.push([path, body]),
              meterResponse: async (_path, body) => void answered.push(body),
            },
          },
        })
      );
      const res = await fetch(`${base}/services/lean/v1/check?x=1`, {
        method: "POST",
        headers: { authorization: "Bearer evs_tok", "content-type": "application/json" },
        body: JSON.stringify({ kind: "theorem" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ check_id: "c1" });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ method: "POST", url: "/base/v1/check?x=1", body: '{"kind":"theorem"}' });
      expect(seen[0]!.headers.authorization).toBe("Bearer deployment-secret");
      expect(JSON.stringify(seen[0]!.headers)).not.toContain("evs_tok");
      expect(charged).toEqual([["/v1/check", { kind: "theorem" }]]);
      expect(answered).toEqual([{ check_id: "c1", status: "done", resource: { wall_ms: 1200 }, pin_id: "p1" }]);

      // A service the deployment does not have; one the session's label is not cleared for.
      const none = await fetch(`${base}/services/elicit`, { method: "POST", headers: { authorization: "Bearer evs_tok" }, body: "{}" });
      expect(none.status).toBe(404);
      expect(await none.text()).toMatch(/has no elicit service/);
    } finally {
      await new Promise((r) => upstream.close(r));
    }
  });

  it("sends nothing for a label the service is not cleared for, or once the budget is spent", async () => {
    const { ProviderNotClearedError } = await import("../../../src/provider-labels.js");
    let sent = 0;
    const service = {
      baseUrl: "http://127.0.0.1:1",
      headers: {},
      clear: async () => {
        throw Object.assign(Object.create(ProviderNotClearedError.prototype), { message: "pangram is not cleared for members" });
      },
      meterRequest: async () => void (sent += 1),
      meterResponse: async () => {},
    };
    const base = await up(session({ services: { pangram: service } }));
    const refused = await fetch(`${base}/services/pangram/task`, { method: "POST", headers: { "x-api-key": "evs_tok" }, body: '{"text":"a b"}' });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toMatch(/not cleared/);
    await gateway!.close();
    const spentBase = await up(session({ services: { pangram: { ...service, clear: async () => {} } } }, 1_000_000, 1_000_000));
    expect((await fetch(`${spentBase}/services/pangram/task`, { method: "POST", headers: { "x-api-key": "evs_tok" }, body: "{}" })).status).toBe(400);
    expect(sent).toBe(0);
  });
});

describe("a session held to the list of hosts", () => {
  const auth = { authorization: "Bearer evs_tok" };

  it("is given nothing private until its container shows it is confined", async () => {
    const { s, seen } = held();
    const base = await up(s);
    for (const path of ["/session", "/session/checkout"]) {
      expect((await fetch(`${base}${path}`, { headers: auth })).status).toBe(403);
    }
    expect((await fetch(`${base}/v1/messages`, { method: "POST", headers: auth, body: "{}" })).status).toBe(403);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: auth, body: "{}" })).status).toBe(403);
    for (const path of ["/openai/v1/responses", "/openrouter/v1/chat/completions", "/endpoints/local/v1/chat/completions", "/services/lean/v1/check"]) {
      expect((await fetch(`${base}${path}`, { method: "POST", headers: auth, body: "{}" })).status).toBe(403);
    }
    // Its spend is not private, and it can always hand back a result.
    expect((await fetch(`${base}/session/spend`, { headers: auth })).status).toBe(200);

    const probed = await fetch(`${base}/session/egress-probe`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ confined: true, reached: [] }),
    });
    expect(probed.status).toBe(200);
    expect(seen.probes).toEqual([{ confined: true, reached: [] }]);
    expect(await (await fetch(`${base}/session`, { headers: auth })).json()).toEqual({ brief: "measure the matcher" });
  });

  it("stays refused when its container reached the internet without the gateway", async () => {
    const { s, seen } = held();
    const base = await up(s);
    await fetch(`${base}/session/egress-probe`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ confined: false, reached: ["1.1.1.1:443"] }),
    });
    expect(seen.probes).toEqual([{ confined: false, reached: ["1.1.1.1:443"] }]);
    const res = await fetch(`${base}/session`, { headers: auth });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/reached the internet without the gateway/);
  });

  it("asks an open session for no probe", async () => {
    const base = await up(session());
    expect((await fetch(`${base}/session`, { headers: auth })).status).toBe(200);
  });

  it("refuses a tunnel without the session's token, to an open session, and to a host off the list", async () => {
    const { s, seen } = held(["registry.npmjs.org"]);
    const base = await up(s);
    expect(await connectThrough(base, "registry.npmjs.org:443", null)).toBe(407);
    expect(await connectThrough(base, "registry.npmjs.org:443", "other")).toBe(407);
    expect(await connectThrough(base, "collector.example:443", "evs_tok")).toBe(403);
    expect(seen.tunnels).toEqual([["collector.example", false]]);

    await gateway!.close();
    const open = await up(session());
    expect(await connectThrough(open, "registry.npmjs.org:443", "evs_tok")).toBe(403);
  });
});

/** Send a plain HTTP request through the gateway, as a client behind HTTP_PROXY does; its status and body. */
function getThrough(base: string, address: string, token: string | null): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: hostname,
        port,
        method: "GET",
        path: address,
        headers: token ? { "proxy-authorization": `Basic ${Buffer.from(`session:${token}`).toString("base64")}` } : {},
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("plain HTTP through the gateway", () => {
  it("is refused without the session's token, to an open session, off the list, and to an address inside", async () => {
    const { s, seen } = held(["example.org"]);
    const base = await up(s);
    expect((await getThrough(base, "http://example.org/", null)).status).toBe(407);
    const off = await getThrough(base, "http://collector.example/leak", "evs_tok");
    expect(off.status).toBe(403);
    expect(off.body).toMatch(/not on this deployment's list/);
    expect(seen.tunnels).toEqual([["collector.example", false]]);
    await gateway!.close();

    const any = held("any");
    const anyBase = await up(any.s);
    const inside = await getThrough(anyBase, "http://127.0.0.1/", "evs_tok");
    expect(inside.status).toBe(403);
    expect(inside.body).toMatch(/not a public address/);
    expect((await getThrough(anyBase, "http://example.org:8080/", "evs_tok")).body).toMatch(/port 8080/);
    await gateway!.close();

    const open = await up(session());
    expect((await getThrough(open, "http://example.org/", "evs_tok")).status).toBe(403);
  });
});

describe("where a tunnel may go", () => {
  const publicAt = async () => [{ address: "104.16.0.1" }];

  it("opens to port 443 of a listed host, or one under it, that resolves to public addresses", async () => {
    expect(await tunnelTarget("registry.npmjs.org:443", ["registry.npmjs.org"], publicAt)).toEqual({
      host: "registry.npmjs.org",
      address: "104.16.0.1",
      port: 443,
    });
    expect(await tunnelTarget("files.pythonhosted.org:443", ["pythonhosted.org"], publicAt)).toMatchObject({ port: 443 });
  });

  it("refuses another port, an address, a host off the list, and a host that resolves inside", async () => {
    const list = ["registry.npmjs.org"];
    expect(await tunnelTarget("registry.npmjs.org:80", list, publicAt)).toMatchObject({ refused: expect.stringMatching(/port 80/) });
    expect(await tunnelTarget("104.16.0.1:443", list, publicAt)).toMatchObject({ refused: expect.stringMatching(/address/) });
    expect(await tunnelTarget("notregistry.npmjs.org.evil:443", list, publicAt)).toMatchObject({
      refused: expect.stringMatching(/not on/),
    });
    expect(await tunnelTarget("registry.npmjs.org:443", list, async () => [{ address: "10.0.0.5" }])).toMatchObject({
      refused: expect.stringMatching(/10\.0\.0\.5/),
    });
    expect(
      await tunnelTarget("registry.npmjs.org:443", list, async () => {
        throw new Error("ENOTFOUND");
      })
    ).toMatchObject({ refused: expect.stringMatching(/does not resolve/) });
  });

  it("opens to any host that resolves to public addresses where the list is any, and to a public address", async () => {
    expect(await tunnelTarget("www.nature.com:443", "any", publicAt)).toMatchObject({ host: "www.nature.com", port: 443 });
    expect(await tunnelTarget("104.16.0.1:443", "any", publicAt)).toMatchObject({ address: "104.16.0.1" });
    expect(await tunnelTarget("10.0.0.5:443", "any", publicAt)).toMatchObject({ refused: expect.stringMatching(/not a public address/) });
    expect(await tunnelTarget("inside.example:443", "any", async () => [{ address: "169.254.169.254" }])).toMatchObject({
      refused: expect.stringMatching(/169\.254/),
    });
  });

  it("forwards plain HTTP to port 80 alone", async () => {
    expect(await tunnelTarget("example.org", ["example.org"], publicAt, 80)).toMatchObject({ port: 80 });
    expect(await tunnelTarget("example.org:443", ["example.org"], publicAt, 80)).toMatchObject({ refused: expect.stringMatching(/port 80/) });
  });
});

describe("the proxy's token", () => {
  const req = (value: string) => ({ headers: { "proxy-authorization": value } }) as never;

  it("is the password of Basic credentials, or a bearer", () => {
    expect(proxyToken(req(`Basic ${Buffer.from("session:evs_tok").toString("base64")}`))).toBe("evs_tok");
    expect(proxyToken(req("Bearer evs_tok"))).toBe("evs_tok");
    expect(proxyToken({ headers: {} } as never)).toBeNull();
  });
});

describe("the deployment's graph, for the copy", () => {
  it("serves the deployment's migrations", async () => {
    const base = await up(session());
    const res = await fetch(`${base}/session/migrations`, { headers: { "x-api-key": "evs_tok" } });
    expect(await res.json()).toEqual({ "0000_start.sql": "CREATE TABLE claims ();", "meta/_journal.json": "{}" });
  });

  it("streams the rows, compressed, and ends with each table's count", async () => {
    const base = await up(
      session({
        data: async (write) => {
          await write(`{"t":"claims","r":{"id":1}}\n`);
          await write(`{"t":"claims","r":{"id":2}}\n`);
          return { claims: 2 };
        },
      })
    );
    const res = await fetch(`${base}/session/data`, { headers: { "x-api-key": "evs_tok" } });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const lines = (await res.text()).trim().split("\n");
    expect(lines).toEqual([`{"t":"claims","r":{"id":1}}`, `{"t":"claims","r":{"id":2}}`, `{"end":true,"counts":{"claims":2}}`]);
  });

  it("cuts the stream short, with no end line, when the export fails", async () => {
    const base = await up(
      session({
        data: async (write) => {
          await write(`{"t":"claims","r":{"id":1}}\n`);
          throw new Error("the database went away");
        },
      })
    );
    // Cut before or after the headers went out: either way, no end line.
    const text = await fetch(`${base}/session/data`, { headers: { "x-api-key": "evs_tok" } })
      .then((res) => res.text())
      .catch(() => "");
    expect(text).not.toContain(`"end":true`);
  });

  it("says so when the session starts from the fixtures", async () => {
    const base = await up(session());
    const res = await fetch(`${base}/session/data`, { headers: { "x-api-key": "evs_tok" } });
    expect(res.status).toBe(404);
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
