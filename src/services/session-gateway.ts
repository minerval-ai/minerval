/**
 * The session gateway: what a container session's container talks to
 * instead of the world (docs/eval-sessions.md, "The gateway";
 * docs/experiment-sessions.md). The session kinds that run Claude Code in a
 * container of its own share it: each worker starts one and registers its
 * live sessions on it, each with what that kind offers.
 *
 * A session's model calls come here with the session's token as their key.
 * Each is relayed through the LLM seam (client.ts relayMessages and
 * relayOpenAiDialect) inside the session's own run, which the worker opened
 * with withAgent: so the call is metered on the session's budget and
 * recorded as a step of its run, and "no model call outside a run" holds
 * with no exception (docs/run-log.md). Calls on the /test/ routes are calls
 * to a model under test, which a session kind that offers them can hold
 * (an experiment session's pre-registration) and records apart from the
 * session's own.
 *
 * The gateway also answers the session's runner: what it needs to start
 * (GET /session), its spend (GET /session/spend), and what it hands back
 * when it ends (POST /session/result); and, where the session kind offers
 * them, a checkout (GET /session/checkout), the graph as an MCP server at
 * /mcp, embeddings, the deployment's outside services, and routes of the
 * session kind's own (GatewaySession.routes).
 *
 * It is also the container's only way to the open internet, where the
 * session kind holds sessions to a list of hosts ("allowlist"). The
 * container's network reaches nothing but the gateway, and the gateway
 * answers CONNECT as an HTTPS proxy: it opens a tunnel only to port 443 of
 * a host on the session's list that resolves to public addresses, and
 * refuses anything else. Before the container is told its brief or given
 * anything private, its runner reports whether it could reach the internet
 * without the gateway (POST /session/egress-probe); until it reports that it
 * could not, those routes are refused, and a container that could is
 * stopped by the worker.
 *
 * It lives in the worker's process, not the API's: a run is a context of
 * the process that opened it, and the worker is the one that holds it open
 * for the hours a session lasts.
 */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createGzip } from "node:zlib";
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as tcpConnect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { hostOnList } from "./egress-hosts.js";
import { isPrivateIp } from "./url-guard.js";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { OpenAiDialectRelayRequest, RelayResult } from "../llm/providers/types.js";
import type { OpenAiDialectProvider } from "../llm/client.js";
import { EndpointUnmeteredError } from "../llm/providers/endpoint.js";
import { RelayUnavailableError } from "../llm/errors.js";
import { ProviderNotAllowedError, ProviderNotClearedError } from "../provider-labels.js";
import { ModelNotPricedError } from "../llm/pricing.js";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "./embedding-model.js";
import type { EvalService } from "./eval-services.js";

/** What the gateway knows of one live session. Every function runs inside the session's run. */
export interface GatewaySession {
  id: string;
  /** What the session is called where the gateway answers it: "eval session", "experiment session". */
  noun: string;
  /** What GET /session returns to the runner. */
  start(): Promise<Record<string, unknown>>;
  /** Spent, ceiling and what is left, in micro-USD. */
  spend(): { spentMicroUsd: number; ceilingMicroUsd: number; hostingMicroUsd: number };
  relay(input: {
    path: "messages" | "count_tokens";
    body: Record<string, unknown>;
    betas: string[];
    onEvent?: (event: { type: string; data: unknown }) => void;
    /** True on the /test/ routes: a call to a model under test, not the session's own. */
    underTest?: boolean;
  }): Promise<RelayResult>;
  /** An OpenAI-dialect call from the copy of Minerval the session runs (client.ts relayOpenAiDialect). */
  relayOpenAiDialect(input: {
    provider: OpenAiDialectProvider;
    path: OpenAiDialectRelayRequest["path"];
    body: Record<string, unknown>;
    underTest?: boolean;
  }): Promise<RelayResult>;
  /**
   * Where the session kind offers the /test/ routes (calls to a model under
   * test): why such a call is refused now, or null when it may go. Without
   * it the /test/ routes are not served.
   */
  underTest?: { refusal(): string | null };
  /**
   * Embeddings for the copy of Minerval the session runs: the deployment's
   * one embedding model (embedding-model.ts), cleared for the session's
   * label. Not metered, as nowhere in Minerval: they are too cheap to count.
   */
  embed?(texts: string[]): Promise<{ vectors: number[][]; tokens: number }>;
  /**
   * The deployment's outside services the copy may call through the gateway
   * (eval-services.ts), by name; each function runs inside the session's run.
   */
  services?: Partial<Record<string, EvalService>>;
  /**
   * The deployment's graph for the copy to start from, as JSON lines written
   * through `write` (eval-data.ts), read in the session's run at its label;
   * null or absent where the session starts from the fixtures or the
   * session kind runs no copy of Minerval. Returns the rows written per table.
   */
  data?: ((write: (chunk: string) => Promise<void>) => Promise<Record<string, number>>) | null;
  /** The deployment's own migrations, by path, so the copy's database is built at the deployment's schema. */
  migrations?(): Record<string, string>;
  /** The tarball of the commit the session works on, where the session kind has one. */
  checkout?(): Promise<Response>;
  /** What the runner hands back when the session ends. */
  result(payload: Record<string, unknown>): Promise<void>;
  /**
   * Where the session's container may reach. "allowlist": only through this
   * gateway, to the hosts `hosts()` gives at the time of each request, and
   * nothing private is served until the container's probe says it is
   * confined. "open": the gateway proxies nothing and asks for no probe.
   */
  egress: {
    mode: "allowlist" | "open";
    /**
     * The hosts a tunnel may be opened to: a list, each entry with every
     * host under it, or "any" public host. Asked at each request.
     */
    hosts(): Promise<readonly string[] | "any">;
    /** The container's report of whether it reached the internet without the gateway. */
    probed(result: { confined: boolean; reached: string[] }): void;
    /** A tunnel asked for: the host, and whether it was opened. */
    note(host: string, opened: boolean): void;
  };
  /** The graph's tools, as MCP serves them to the session; each call runs in the session's run. */
  graph?: {
    definitions: { name: string; description?: string; input_schema: unknown }[];
    call(name: string, input: Record<string, unknown>): Promise<string>;
  };
  /**
   * POST routes of the session kind's own, by path (e.g. "/session/preregistration"):
   * each takes the JSON body and answers with JSON or a refusal. Held until
   * the container is shown to be confined, like everything private.
   */
  routes?: Record<string, (body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>>;
}

/** Serve one MCP request (stateless, JSON responses) with the session's graph tools. */
async function serveGraph(session: GatewaySession & { graph: NonNullable<GatewaySession["graph"]> }, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const server = new McpServer({ name: "minerval-graph", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: session.graph.definitions.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      inputSchema: t.input_schema as { type: "object"; properties?: Record<string, unknown> },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const text = await session.graph.call(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
    return { content: [{ type: "text" as const, text }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/**
 * What a session is told of a call that failed: the provider's own error as
 * it answered, or the seam's refusal, which is written for an agent to read
 * (a model the gateway cannot relay, a provider not allowed or not cleared,
 * a model with no price). Anything else is a fault of the worker's, which
 * goes to the worker's log and reaches the session as a plain failure.
 */
function failureOf(err: unknown): { status: number; body: Record<string, unknown> | null; message: string; known: boolean } {
  if (err instanceof Anthropic.APIError) {
    const status = typeof err.status === "number" ? err.status : 502;
    const body = err.error && typeof err.error === "object" ? (err.error as Record<string, unknown>) : null;
    return { status, body, message: `The provider answered ${status}.`, known: true };
  }
  if (err instanceof OpenAI.APIError) {
    const status = typeof err.status === "number" ? err.status : 502;
    const body = err.error && typeof err.error === "object" ? { error: err.error as Record<string, unknown> } : null;
    return { status, body, message: `The provider answered ${status}.`, known: true };
  }
  if (err instanceof EndpointUnmeteredError) return { status: 502, body: null, message: err.message, known: true };
  if (
    err instanceof RelayUnavailableError ||
    err instanceof ProviderNotAllowedError ||
    err instanceof ProviderNotClearedError ||
    err instanceof ModelNotPricedError
  ) {
    return { status: 400, body: null, message: err.message, known: true };
  }
  return { status: 502, body: null, message: "The gateway could not relay this call; the worker's log says why.", known: false };
}

/** sha256 of a token, as the session's row records it. */
export function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** The largest body read: a request with images, or a session's transcript and patches. */
const MAX_BODY_BYTES = 256 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** An error in the Messages API's own shape, which Claude Code reads and shows. */
function apiError(res: ServerResponse, status: number, type: string, message: string): void {
  sendJson(res, status, { type: "error", error: { type, message } });
}

/** The token a request carries, as x-api-key or a bearer. */
export function presentedToken(req: IncomingMessage): string | null {
  const key = req.headers["x-api-key"];
  if (typeof key === "string" && key) return key;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim() || null;
  return null;
}

/**
 * The token a proxy request carries, in Proxy-Authorization: Basic, as a
 * client writes it from a proxy address `http://session:<token>@gateway`.
 * The password is the token; a bearer is taken too.
 */
export function proxyToken(req: IncomingMessage): string | null {
  const auth = req.headers["proxy-authorization"];
  if (typeof auth !== "string") return null;
  const [scheme, value] = auth.trim().split(/\s+/, 2);
  if (!scheme || !value) return null;
  if (scheme.toLowerCase() === "bearer") return value;
  if (scheme.toLowerCase() !== "basic") return null;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return (colon === -1 ? decoded : decoded.slice(colon + 1)) || null;
}

/**
 * Where the copy of Minerval a session runs sends its other providers'
 * calls, each on the API its adapter speaks: OpenAI's Responses API,
 * OpenRouter's Chat Completions, and Chat Completions for each endpoint the
 * deployment declares. The runner points the copy's adapters here
 * (OPENAI_BASE_URL, OPENROUTER_BASE_URL, MODEL_ENDPOINTS).
 */
export function openAiDialectRoute(
  pathname: string
): { provider: OpenAiDialectProvider; path: OpenAiDialectRelayRequest["path"] } | null {
  if (pathname === "/openai/v1/responses") return { provider: { kind: "openai" }, path: "responses" };
  if (pathname === "/openrouter/v1/chat/completions") return { provider: { kind: "openrouter" }, path: "chat/completions" };
  const endpoint = /^\/endpoints\/([a-z0-9][a-z0-9_-]*)\/v1\/chat\/completions$/.exec(pathname);
  if (endpoint) return { provider: { kind: "endpoint", name: endpoint[1]! }, path: "chat/completions" };
  return null;
}

/** The prefix of the routes for a model under test: /test/v1/messages, /test/openai/v1/responses, ... */
export const UNDER_TEST_PREFIX = "/test";

/** The route without its /test prefix, and whether it had one. */
export function underTestRoute(pathname: string): { pathname: string; underTest: boolean } {
  return pathname.startsWith(`${UNDER_TEST_PREFIX}/`)
    ? { pathname: pathname.slice(UNDER_TEST_PREFIX.length), underTest: true }
    : { pathname, underTest: false };
}

/** The routes that serve a session something it must not have before it is shown to be confined. */
const HELD_UNTIL_CONFINED = new Set([
  "/session",
  "/session/checkout",
  "/session/data",
  "/session/migrations",
  "/mcp",
  "/v1/messages",
  "/v1/messages/count_tokens",
  "/openai/v1/embeddings",
]);
const heldUntilConfined = (pathname: string, session: GatewaySession): boolean =>
  pathname.startsWith(`${UNDER_TEST_PREFIX}/`) ||
  HELD_UNTIL_CONFINED.has(pathname) ||
  openAiDialectRoute(pathname) !== null ||
  pathname.startsWith("/services/") ||
  Boolean(session.routes && pathname in session.routes);

/** The headers a relayed request or answer does not carry on: the hop's own, and the copy's key. */
const HOP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
  "authorization",
  "x-api-key",
  "proxy-authorization",
]);

/**
 * Why a connection is refused, or where to open it: a tunnel to port 443
 * (CONNECT), or a plain HTTP request to port 80 (`port` 80 given), to a
 * host on the list, or any host where the list is "any", that resolves to
 * public addresses only. The gateway resolves the name itself: the
 * container's network resolves no outside name, and its copy of Minerval
 * leaves the name to the gateway (url-guard.ts, sentThroughCheckingProxy).
 */
export async function tunnelTarget(
  target: string,
  hosts: readonly string[] | "any",
  resolve: (host: string) => Promise<Array<{ address: string }>> = (h) => lookup(h, { all: true, verbatim: true }),
  defaultPort = 443
): Promise<{ refused: string } | { host: string; address: string; port: number }> {
  const parts = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(target);
  if (!parts) return { refused: `${target} is not a host and port` };
  const host = parts[1]!.replace(/^\[|\]$/g, "").toLowerCase();
  const port = parts[2] ? Number(parts[2]) : defaultPort;
  if (!host) return { refused: "names no host" };
  if (port !== defaultPort) {
    return { refused: `port ${port}: only ${defaultPort === 443 ? "HTTPS (443) is tunnelled" : "HTTP on port 80 is forwarded"}` };
  }
  if (isIP(host)) {
    if (hosts !== "any") return { refused: `${host} is an address, not a host on the list` };
    if (isPrivateIp(host)) return { refused: `${host} is not a public address` };
    return { host, address: host, port };
  }
  if (hosts !== "any" && !hostOnList(host, hosts)) return { refused: `${host} is not on this deployment's list of hosts a session may reach` };
  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolve(host);
  } catch {
    return { refused: `${host} does not resolve` };
  }
  if (addresses.length === 0) return { refused: `${host} does not resolve` };
  const inside = addresses.find((a) => isPrivateIp(a.address));
  if (inside) return { refused: `${host} resolves to ${inside.address}, which is not a public address` };
  return { host, address: addresses[0]!.address, port };
}

/**
 * What to keep of a request on the run log: what is new since the session's
 * last call in the same conversation. Every request repeats its whole
 * conversation, so keeping each one whole would store a long session's
 * history once per call. A conversation is known by its system prompt and
 * first message; its system prompt and tool names are kept on its first
 * call, and a conversation that shrank (compacted) is kept whole again.
 */
export class RequestDeltas {
  private seen = new Map<string, number>();

  record(body: Record<string, unknown>): Record<string, unknown> {
    const messages = Array.isArray(body.messages) ? (body.messages as unknown[]) : [];
    const key = createHash("sha256")
      .update(JSON.stringify(body.system ?? null))
      .update("\n")
      .update(JSON.stringify(messages[0] ?? null))
      .digest("hex")
      .slice(0, 16);
    const before = this.seen.get(key);
    const from = before !== undefined && before <= messages.length ? before : 0;
    this.seen.set(key, messages.length);
    const { messages: _all, system, tools, ...rest } = body;
    return {
      conversation: key,
      from,
      ...(from === 0
        ? {
            system,
            tools: Array.isArray(tools) ? (tools as { name?: string }[]).map((t) => t?.name ?? null) : undefined,
          }
        : {}),
      messages: messages.slice(from),
      params: rest,
    };
  }
}

export interface Gateway {
  server: Server;
  register(token: string, session: GatewaySession): void;
  unregister(token: string): void;
  close(): Promise<void>;
}

/**
 * Start the gateway on `port`. Sessions are registered by the worker as it
 * launches them and unregistered when they close; a token not registered
 * here is refused, so a stopped session's container can spend nothing.
 */
export function startGateway(port: number, log: (...a: unknown[]) => void = console.log): Gateway {
  const sessions = new Map<string, GatewaySession>();
  /** Per token: whether the container reported that it could not reach the internet without the gateway. */
  const confined = new Map<string, boolean>();

  const server = createServer((req, res) => {
    void handle(req, res).catch((err) => {
      log("[gateway] request failed:", err instanceof Error ? err.message : err);
      apiError(res, 500, "api_error", "The gateway failed on this request.");
    });
  });

  // A plain HTTP request sent through the gateway as the container's proxy
  // (HTTP_PROXY): the request names the whole address, and is forwarded to
  // port 80 of a host the session may reach, as a tunnel is opened for HTTPS.
  async function forwardHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const deny = (status: number, reason: string) => {
      if (res.headersSent) return void res.end();
      res.writeHead(status, { "content-type": "text/plain", connection: "close" });
      res.end(`${reason}\n`);
    };
    const token = proxyToken(req);
    const session = token ? sessions.get(token) : undefined;
    if (!session) return deny(407, "This proxy serves live sessions only, with the session's token.");
    if (session.egress.mode !== "allowlist") return deny(403, "This session is not held to a list of hosts; the gateway proxies nothing for it.");
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      return deny(400, "The request names no address.");
    }
    const t = await tunnelTarget(target.host, await session.egress.hosts(), undefined, 80);
    if ("refused" in t) {
      session.egress.note(target.hostname, false);
      return deny(403, `Refused: ${t.refused}.`);
    }
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: target.host };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    const upstream = httpRequest(
      { host: t.address, port: t.port, method: req.method, path: `${target.pathname}${target.search}`, headers },
      (answer) => {
        session.egress.note(t.host, true);
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      }
    );
    upstream.setTimeout(10 * 60_000, () => upstream.destroy());
    upstream.on("error", () => deny(502, `Refused: ${t.host} could not be reached.`));
    req.pipe(upstream);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url?.startsWith("http://")) return forwardHttp(req, res);
    const url = new URL(req.url ?? "/", "http://gateway");
    const asked = url.pathname;
    if (req.method === "GET" && url.pathname === "/health") return sendJson(res, 200, { ok: true, sessions: sessions.size });
    const token = presentedToken(req);
    const session = token ? sessions.get(token) : undefined;
    if (!session) return apiError(res, 401, "authentication_error", "This token names no live session.");

    if (req.method === "POST" && url.pathname === "/session/egress-probe") {
      let body: { confined?: unknown; reached?: unknown };
      try {
        body = JSON.parse((await readBody(req)).toString("utf8")) as typeof body;
      } catch {
        return apiError(res, 400, "invalid_request_error", "The probe's report is not JSON.");
      }
      const ok = body.confined === true;
      const reached = Array.isArray(body.reached) ? body.reached.map(String).slice(0, 20) : [];
      confined.set(token!, ok);
      session.egress.probed({ confined: ok, reached });
      return sendJson(res, 200, { ok: true, confined: ok });
    }
    if (session.egress.mode === "allowlist" && heldUntilConfined(asked, session) && confined.get(token!) !== true) {
      return apiError(
        res,
        403,
        "permission_error",
        confined.get(token!) === false
          ? "This session's container reached the internet without the gateway, so it is given nothing and is being stopped."
          : "This session's container has not yet shown that it reaches the internet only through the gateway " +
              "(POST /session/egress-probe), so nothing is served to it yet."
      );
    }

    // A call to a model under test: the same relays, on the /test/ routes,
    // where the session kind offers them and does not hold them now.
    const route = underTestRoute(asked);
    if (route.underTest) {
      if (!session.underTest) {
        return apiError(res, 404, "not_found_error", `This ${session.noun} has no routes for a model under test.`);
      }
      const refusal = session.underTest.refusal();
      if (refusal) return apiError(res, 403, "permission_error", refusal);
      url.pathname = route.pathname;
    }
    const underTest = route.underTest;

    if (req.method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/v1/messages/count_tokens")) {
      const path = url.pathname.endsWith("count_tokens") ? "count_tokens" : "messages";
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        return apiError(res, 400, "invalid_request_error", "The request body is not JSON.");
      }
      const betaHeader = req.headers["anthropic-beta"];
      const betas = (Array.isArray(betaHeader) ? betaHeader.join(",") : (betaHeader ?? ""))
        .split(",")
        .map((b) => b.trim())
        .filter(Boolean);
      if (path === "messages") {
        const { spentMicroUsd, ceilingMicroUsd } = session.spend();
        if (spentMicroUsd >= ceilingMicroUsd) {
          const usd = (m: number) => `$${(m / 1_000_000).toFixed(2)}`;
          return apiError(
            res,
            400,
            "invalid_request_error",
            `This ${session.noun}'s budget is spent (${usd(spentMicroUsd)} of ${usd(ceilingMicroUsd)}), so the gateway ` +
              `relays no more model calls. The session ends here; what it handed back is kept.`
          );
        }
      }
      const streamed = path === "messages" && body.stream === true;
      try {
        const result = await session.relay({
          path,
          body,
          betas,
          underTest,
          onEvent: streamed
            ? (event) => {
                if (!res.headersSent) {
                  res.writeHead(200, {
                    "content-type": "text/event-stream",
                    "cache-control": "no-cache",
                    connection: "keep-alive",
                  });
                }
                res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
              }
            : undefined,
        });
        if (streamed) {
          res.end();
          return;
        }
        return sendJson(res, 200, result.body);
      } catch (err) {
        const failure = failureOf(err);
        if (!failure.known) log("[gateway] relay failed:", err instanceof Error ? err.message : err);
        if (res.headersSent) {
          res.write(
            `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: failure.message } })}\n\n`
          );
          res.end();
          return;
        }
        if (failure.body) return sendJson(res, failure.status, failure.body);
        return apiError(res, failure.status, failure.status === 400 ? "invalid_request_error" : "api_error", failure.message);
      }
    }

    // Embeddings, on OpenAI's API, for the deployment's one embedding model:
    // every vector in a graph must come from the same model, so the copy is
    // given no other (embedding-model.ts).
    if (req.method === "POST" && url.pathname === "/openai/v1/embeddings" && session.embed && !underTest) {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        return apiError(res, 400, "invalid_request_error", "The request body is not JSON.");
      }
      const input = typeof body.input === "string" ? [body.input] : body.input;
      if (!Array.isArray(input) || input.length === 0 || !input.every((t) => typeof t === "string")) {
        return apiError(res, 400, "invalid_request_error", "input must be a string or a list of strings.");
      }
      if (body.model !== EMBEDDING_MODEL || (body.dimensions !== undefined && body.dimensions !== EMBEDDING_DIMENSIONS)) {
        return apiError(
          res,
          400,
          "invalid_request_error",
          `The gateway embeds with ${EMBEDDING_MODEL} at ${EMBEDDING_DIMENSIONS} dimensions only, the model every vector in a graph comes from.`
        );
      }
      const { spentMicroUsd, ceilingMicroUsd } = session.spend();
      if (spentMicroUsd >= ceilingMicroUsd) {
        return apiError(res, 400, "invalid_request_error", `This ${session.noun}'s budget is spent, so the gateway relays no more model calls.`);
      }
      try {
        const { vectors, tokens } = await session.embed(input as string[]);
        return sendJson(res, 200, {
          object: "list",
          // In the encoding asked for: OpenAI's SDK asks for base64 unless told otherwise.
          data: vectors.map((embedding, index) => ({
            object: "embedding",
            index,
            embedding: body.encoding_format === "base64" ? Buffer.from(new Float32Array(embedding).buffer).toString("base64") : embedding,
          })),
          model: EMBEDDING_MODEL,
          usage: { prompt_tokens: tokens, total_tokens: tokens },
        });
      } catch (err) {
        const failure = failureOf(err);
        if (!failure.known) log("[gateway] embedding failed:", err instanceof Error ? err.message : err);
        if (failure.body) return sendJson(res, failure.status, failure.body);
        return apiError(res, failure.status, failure.status === 400 ? "invalid_request_error" : "api_error", failure.message);
      }
    }

    // The deployment's outside services (eval-services.ts): sent on to the
    // deployment's own address with its credential, in the session's run,
    // and charged to the session's budget as the deployment charges for them.
    const serviceRoute = underTest ? null : /^\/services\/([a-z_]+)(\/.*)?$/.exec(url.pathname);
    if (serviceRoute) {
      const name = serviceRoute[1]!;
      const service = session.services?.[name];
      if (!service) {
        return apiError(res, 404, "not_found_error", `The deployment has no ${name} service, so the copy goes without it, as the deployment does.`);
      }
      const { spentMicroUsd, ceilingMicroUsd } = session.spend();
      if (spentMicroUsd >= ceilingMicroUsd) {
        return apiError(res, 400, "invalid_request_error", `This ${session.noun}'s budget is spent, so the gateway relays no more calls.`);
      }
      const raw = req.method === "GET" || req.method === "HEAD" ? null : await readBody(req);
      let body: unknown = null;
      try {
        body = raw && raw.length > 0 ? JSON.parse(raw.toString("utf8")) : null;
      } catch {
        body = null;
      }
      try {
        await service.clear();
      } catch (err) {
        const failure = failureOf(err);
        return apiError(res, failure.status, failure.status === 400 ? "invalid_request_error" : "api_error", failure.message);
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!HOP_HEADERS.has(k) && typeof v === "string") headers[k] = v;
      }
      Object.assign(headers, service.headers);
      const started = Date.now();
      let answer: Response;
      try {
        answer = await fetch(`${service.baseUrl.replace(/\/+$/, "")}${serviceRoute[2] ?? ""}${url.search}`, {
          method: req.method,
          headers,
          body: raw ?? undefined,
        });
      } catch (err) {
        log(`[gateway] ${name} unreachable:`, err instanceof Error ? err.message : err);
        return apiError(res, 502, "api_error", `The deployment's ${name} service could not be reached.`);
      }
      // The call went through: it is charged, whatever it answered, as the deployment charges it.
      if (answer.status < 400) await service.meterRequest(serviceRoute[2] ?? "/", body);
      const out: Record<string, string> = {};
      answer.headers.forEach((v, k) => {
        if (!HOP_HEADERS.has(k)) out[k] = v;
      });
      if ((answer.headers.get("content-type") ?? "").includes("application/json")) {
        const text = await answer.text();
        try {
          await service.meterResponse(serviceRoute[2] ?? "/", JSON.parse(text), Date.now() - started);
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw err;
        }
        res.writeHead(answer.status, out);
        res.end(text);
        return;
      }
      res.writeHead(answer.status, out);
      if (answer.body) {
        const reader = answer.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      }
      res.end();
      return;
    }

    const dialect = req.method === "POST" ? openAiDialectRoute(url.pathname) : null;
    if (!dialect && /^\/(openai|openrouter|endpoints)\//.test(url.pathname)) {
      return apiError(
        res,
        404,
        "not_found_error",
        "The gateway relays these calls only, each on the API Minerval's own adapter speaks: POST /openai/v1/responses, " +
          "POST /openrouter/v1/chat/completions and POST /endpoints/<name>/v1/chat/completions" +
          (session.embed ? ", and POST /openai/v1/embeddings." : ".")
      );
    }
    if (dialect) {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        return apiError(res, 400, "invalid_request_error", "The request body is not JSON.");
      }
      const { spentMicroUsd, ceilingMicroUsd } = session.spend();
      if (spentMicroUsd >= ceilingMicroUsd) {
        return apiError(res, 400, "invalid_request_error", `This ${session.noun}'s budget is spent, so the gateway relays no more model calls.`);
      }
      try {
        const result = await session.relayOpenAiDialect({ ...dialect, body, underTest });
        return sendJson(res, 200, result.body);
      } catch (err) {
        const failure = failureOf(err);
        if (!failure.known) log("[gateway] relay failed:", err instanceof Error ? err.message : err);
        if (failure.body) return sendJson(res, failure.status, failure.body);
        return apiError(res, failure.status, failure.status === 400 ? "invalid_request_error" : "api_error", failure.message);
      }
    }

    // The /test/ routes carry calls to a model under test and nothing else.
    if (underTest) return apiError(res, 404, "not_found_error", `No route ${req.method} ${asked}.`);
    if (req.method === "GET" && url.pathname === "/session") return sendJson(res, 200, await session.start());
    if (req.method === "GET" && url.pathname === "/session/spend") {
      const s = session.spend();
      return sendJson(res, 200, {
        spent_micro_usd: s.spentMicroUsd,
        ceiling_micro_usd: s.ceilingMicroUsd,
        hosting_micro_usd: s.hostingMicroUsd,
        remaining_micro_usd: Math.max(0, s.ceilingMicroUsd - s.spentMicroUsd),
      });
    }
    if (req.method === "GET" && url.pathname === "/session/migrations" && session.migrations) {
      return sendJson(res, 200, session.migrations());
    }
    if (req.method === "GET" && url.pathname === "/session/data") {
      if (!session.data) return apiError(res, 404, "not_found_error", "This session starts from the fixtures, not the deployment's graph.");
      res.writeHead(200, { "content-type": "application/x-ndjson", "content-encoding": "gzip" });
      const gz = createGzip();
      gz.pipe(res);
      try {
        const counts = await session.data(async (chunk) => {
          if (!gz.write(chunk)) await once(gz, "drain");
        });
        gz.end(JSON.stringify({ end: true, counts }) + "\n");
        await once(res, "finish");
      } catch (err) {
        // The answer has begun, so no error can follow it: it is cut short,
        // and the runner, finding no end line, tells the session the copy failed.
        console.error(`[session-gateway] the graph's export for session ${session.id} failed:`, err);
        gz.destroy();
        res.destroy();
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/session/checkout" && session.checkout) {
      const upstream = await session.checkout();
      if (!upstream.ok || !upstream.body) {
        return apiError(res, 502, "api_error", `The checkout could not be fetched (${upstream.status}).`);
      }
      res.writeHead(200, { "content-type": "application/gzip" });
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
      return;
    }
    if (url.pathname === "/mcp" && session.graph) {
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" });
        res.end();
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8"));
      } catch {
        return apiError(res, 400, "invalid_request_error", "The request body is not JSON.");
      }
      return serveGraph(session as GatewaySession & { graph: NonNullable<GatewaySession["graph"]> }, req, res, body);
    }
    const own = req.method === "POST" ? session.routes?.[url.pathname] : undefined;
    if (own) {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        return apiError(res, 400, "invalid_request_error", "The request body is not JSON.");
      }
      const answer = await own(body);
      return sendJson(res, answer.status, answer.body);
    }
    if (req.method === "POST" && url.pathname === "/session/result") {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
      } catch {
        return apiError(res, 400, "invalid_request_error", "The result is not JSON.");
      }
      await session.result(payload);
      return sendJson(res, 200, { ok: true });
    }
    return apiError(res, 404, "not_found_error", `No route ${req.method} ${url.pathname}.`);
  }

  // The container's HTTPS proxy: a tunnel to a listed host, for a session
  // held to the list. Anything else is refused with the reason, which the
  // client in the container shows.
  server.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
    const refuse = (status: number, reason: string) => {
      client.end(`HTTP/1.1 ${status} ${status === 407 ? "Proxy Authentication Required" : "Forbidden"}\r\n` +
        `content-type: text/plain\r\nconnection: close\r\n\r\n${reason}\n`);
    };
    client.on("error", () => undefined);
    const token = proxyToken(req);
    const session = token ? sessions.get(token) : undefined;
    if (!session) return refuse(407, "This proxy serves live sessions only, with the session's token.");
    if (session.egress.mode !== "allowlist") return refuse(403, "This session is not held to a list of hosts; the gateway proxies nothing for it.");
    const target = req.url ?? "";
    void session.egress
      .hosts()
      .then((hosts) => tunnelTarget(target, hosts))
      .then((t) => {
        if ("refused" in t) {
          session.egress.note(target.replace(/:\d+$/, ""), false);
          return refuse(403, `Refused: ${t.refused}.`);
        }
        const upstream: Socket = tcpConnect(t.port, t.address, () => {
          session.egress.note(t.host, true);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.setTimeout(10 * 60_000, () => upstream.destroy());
        upstream.on("error", () => {
          if (!client.destroyed) refuse(403, `Refused: ${t.host} could not be reached.`);
        });
        client.on("close", () => upstream.destroy());
      })
      .catch((err) => {
        log("[gateway] tunnel failed:", err instanceof Error ? err.message : err);
        refuse(403, "Refused: the gateway could not open this tunnel.");
      });
  });

  server.listen(port);
  log(`[gateway] listening on ${port}`);
  return {
    server,
    register(token, session) {
      sessions.set(token, session);
    },
    unregister(token) {
      sessions.delete(token);
      confined.delete(token);
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
