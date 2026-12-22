/**
 * A view in a private graph on an open graph, as the source of a site its
 * owner runs (#1807), against the real app started with PRIVATE_GRAPHS on, the
 * real tables and the database's own enforcement.
 *
 *  - A key made for the view at its label reads its content, its schema and
 *    its changes, and nothing else; nobody without it reads any of them.
 *  - A read-only key reads what its person reads and changes nothing, over
 *    the routes and over MCP.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "private-graphs-views-web-tier-key";

vi.hoisted(() => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_open_views`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  process.env.PRIVATE_GRAPHS = "on";
  process.env.API_KEYS = "private-graphs-views-web-tier-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROVIDER_LABELS;
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embeddings in tests");
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { runAtLabel } from "../../src/llm/usage-context.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import { executeViewTool } from "../../src/llm/tools/view-tools.js";
import { proposedArtifactSchema } from "../../src/schemas/kinds.js";
import { mintArtifact } from "../../src/services/artifact-mint.js";

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and removes rows at every label.", fn);

let app: FastifyInstance;

interface Person {
  id: string;
  externalId: string;
}

async function signIn(name: string): Promise<Person> {
  const externalId = `oidc:${name}-${randomUUID()}`;
  const res = await app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload: { external_id: externalId, display_name: name },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { id: res.json().user.id, externalId };
}

function as(person: Person, request: { method?: string; url: string; payload?: unknown }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": person.externalId },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

let alice: Person;
let bob: Person;
let base: string;

beforeAll(async () => {
  setNoContextSessionForTests(null);
  resetProviderClearanceForTests();
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
  alice = await signIn("views-alice");
  bob = await signIn("views-bob");
  const made = await as(alice, { method: "POST", url: "/private-graphs", payload: {} });
  expect(made.statusCode, made.body).toBe(201);
  base = made.json().graph.base_label;
});

afterAll(async () => {
  await app?.close();
  await system(async () => {
    const labels = (await rawQuery<{ name: string }>(`SELECT name FROM labels WHERE graph_id IS NOT NULL`)).map((l) => l.name);
    for (const table of ["jobs", "node_messages", "view_versions", "artifact_documents", "artifact_specs", "contributions", "claims"]) {
      await rawQuery(`DELETE FROM ${table} WHERE sensitivity_label = ANY($1::text[])`, [labels]).catch(() => undefined);
    }
    await rawQuery(`DELETE FROM administrative_events WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM provider_clearances WHERE label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM label_reads WHERE label = ANY($1::text[])`, [labels]);
    await rawQuery(`UPDATE private_graphs SET base_label = NULL`);
    await rawQuery(`DELETE FROM labels WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM private_graphs`);
  });
  setNoContextSessionForTests({ role: "owner", label: "public" });
});

const SCHEMA = { type: "object", additionalProperties: { "x-minerval-node": true } };

/** A view at `label`, written with one node of the graph in it, as its Steward's run there would. */
async function viewAt(label: string, text: string): Promise<{ view: string; node: string }> {
  return system(() =>
    runAtLabel(label, "a test's Steward", async () => {
      const [claim] = await rawQuery<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [text, label]);
      const { id } = await mintArtifact({
        title: `A view ${randomUUID()}`,
        statement: "For our site",
        proposed: proposedArtifactSchema.parse({ subtype: "view", parts: { json_schema: SCHEMA } }),
        createdBy: "test",
        pipelineEpoch: "test",
      });
      const said = JSON.parse((await executeViewTool("write_view", { reasoning: "r", content: { it: { $node: claim!.id } } }, { claimId: id }))!);
      expect(said.success, said.message).toBe(true);
      return { view: id, node: claim!.id };
    })
  );
}

const withKey = (key: string, request: { method?: string; url: string; payload?: unknown }) =>
  app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": key, accept: "application/json, text/event-stream" },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });

describe("a key made for one view", () => {
  let mine: { view: string; node: string };
  let other: { view: string; node: string };
  let key: string;

  beforeAll(async () => {
    mine = await viewAt(base, "Our renewals lapse at the notice");
    other = await viewAt(base, "Another matter");
    const made = await as(alice, { method: "POST", url: "/api-keys", payload: { name: "site", label: base, view_id: mine.view } });
    expect(made.statusCode, made.body).toBe(201);
    expect(made.json()).toMatchObject({ read_only: true, view_id: mine.view });
    key = made.json().key;
  });

  it("reads the view's content and schema, and nobody without it does", async () => {
    const read = await withKey(key, { url: `/claims/${mine.view}/view` });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ schema_version: 1, data: { it: { id: mine.node, text: "Our renewals lapse at the notice" } } });
    expect((await withKey(key, { url: `/claims/${mine.view}/view/schema` })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/claims/${mine.view}/view` })).statusCode).toBe(404);
    expect((await as(bob, { url: `/claims/${mine.view}/view` })).statusCode).toBe(404);
  });

  it("reads nothing else its person reads", async () => {
    for (const request of [
      { url: `/claims/${other.view}/view` },
      { url: `/claims/${mine.view}` },
      { url: `/claims/${mine.node}` },
      { url: "/users/me" },
      { method: "POST", url: "/mcp", payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
      { method: "POST", url: "/events/poll", payload: { name: "graph.change" } },
      { method: "POST", url: "/events/poll", payload: { name: "view.changed", arguments: { view_id: other.view } } },
    ]) {
      const res = await withKey(key, request);
      expect([401, 403, 404], `${request.url} ${res.statusCode} ${res.body}`).toContain(res.statusCode);
      expect(res.body).not.toContain("Another matter");
    }
  });

  it("follows the view's changes", async () => {
    const poll = (cursor?: string) =>
      withKey(key, { method: "POST", url: "/events/poll", payload: { name: "view.changed", arguments: { view_id: mine.view }, ...(cursor ? { cursor } : {}) } });
    const first = await poll();
    expect(first.statusCode, first.body).toBe(200);
    await system(() =>
      runAtLabel(base, "a test's Steward", () =>
        rawQuery(
          `INSERT INTO assessments (claim_id, status, confidence, claim_credence, reasoning_trace, sensitivity_label) VALUES ($1, 'supported', 0.8, 0.8, 't', $2)`,
          [mine.node, base]
        )
      )
    );
    const next = await poll(first.json().cursor);
    expect(next.json().events).toMatchObject([{ name: "view.changed", data: { change: "node", node_id: mine.node } }]);
  });

  it("is not made for a view its label does not read, or for no view", async () => {
    for (const view_id of [mine.node, randomUUID()]) {
      const res = await as(alice, { method: "POST", url: "/api-keys", payload: { name: "x", label: base, view_id } });
      expect(res.json()).toMatchObject({ code: "VIEW_NOT_FOUND" });
    }
    expect((await as(alice, { method: "POST", url: "/api-keys", payload: { name: "x", view_id: mine.view } })).statusCode).toBe(404);
    expect((await as(bob, { method: "POST", url: "/api-keys", payload: { name: "x", view_id: mine.view } })).statusCode).toBe(404);
  });
});

describe("a read-only key", () => {
  let key: string;
  let mine: { view: string; node: string };

  beforeAll(async () => {
    mine = await viewAt(base, "Something of ours");
    const made = await as(alice, { method: "POST", url: "/api-keys", payload: { name: "reader", label: base, read_only: true } });
    expect(made.json()).toMatchObject({ read_only: true, view_id: null });
    key = made.json().key;
  });

  it("reads what its person reads at its label and is refused whatever changes anything", async () => {
    const read = await withKey(key, { url: `/claims/${mine.node}` });
    expect(read.statusCode, read.body).toBe(200);
    for (const request of [
      { method: "POST", url: "/claims/propose", payload: { claim: "Something new" } },
      { method: "POST", url: "/sql", payload: { sql: "select 1" } },
      { method: "POST", url: "/events/subscriptions", payload: { name: "graph.change", url: "https://example.org/hook", secret: "whsec_x" } },
    ]) {
      const res = await withKey(key, request);
      expect(res.statusCode, `${request.url} ${res.body}`).toBe(403);
      expect(res.json(), request.url).toMatchObject({ code: "KEY_READ_ONLY", error: expect.stringContaining("read-only") });
    }
  });

  it("is offered over MCP the tools that only read", async () => {
    const res = await withKey(key, { method: "POST", url: "/mcp", payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.body.startsWith("{") ? res.json() : JSON.parse(res.body.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
    const names = (body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["get_claim", "get_view", "poll_events"]));
    for (const writes of ["propose_claim", "query_sql", "subscribe_events", "fund_node"]) expect(names).not.toContain(writes);
  });
});
