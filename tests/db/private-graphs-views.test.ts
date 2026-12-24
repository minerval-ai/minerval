/**
 * A view in a private graph on an open graph, as the source of a site its
 * owner runs (#1807), against the real app started with PRIVATE_GRAPHS on, the
 * real tables and the database's own enforcement.
 *
 *  - A key made for the view at its label reads its content, its schema and
 *    its changes, and nothing else; nobody without it reads any of them.
 *  - A read-only key reads what its person reads and changes nothing, over
 *    the routes and over MCP.
 *  - Its owner can release the view through the graph's gate (#1807). A
 *    version goes whole or not at all, anyone reads what went, a node only
 *    the graph holds is there without its id, and the record holds every
 *    version offered.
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
import { withAgent } from "../../src/llm/usage-context.js";
import { executeRedactorTool } from "../../src/llm/tools/redactor-tools.js";
import { followGraphGates } from "../../src/services/graph-gate-service.js";
import { GRAPH_GATE_CATEGORIES } from "../../src/services/redaction-policy.js";
import { recordViewAssessment } from "../../src/services/view-service.js";
import { creditOwls, OWL } from "./helpers.js";
import Ajv from "ajv/dist/2020.js";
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

describe("releasing a view through the graph's gate", () => {
  let graphId: string;
  let view: string;
  let mine: string;
  let known: string;
  let id: string;

  const anyone = (url: string) => app.inject({ method: "GET", url });
  const gate = async () => (await as(alice, { url: `/private-graphs/${graphId}/gate` })).json().gate;
  const mineAtGate = async () => (await gate()).views.find((v: any) => v.view_id === view);
  const itemNow = async () =>
    (await system(() => rawQuery<{ id: string }>(`SELECT p.id FROM release_pages p JOIN releases s ON s.id = p.release_id WHERE s.subject_ref = $1 ORDER BY p.opened_at DESC LIMIT 1`, [view])))[0]!.id;
  const redactor = async (name: string, input: Record<string, unknown> = {}) => {
    const item = await itemNow();
    return JSON.parse(await runAtLabel(base, "a redactor's run", () => withAgent("redactor", () => executeRedactorTool(name, input, { pageId: item })))) as Record<string, any>;
  };
  const write = (content: unknown, more: Record<string, unknown> = {}) =>
    runAtLabel(base, "a test's Steward", async () => {
      const said = JSON.parse((await executeViewTool("write_view", { reasoning: "r", content, ...more }, { claimId: view }))!);
      expect(said.success, said.message).toBe(true);
    });
  const judge = (summary = "It shows what it says it shows.") =>
    runAtLabel(base, "a test's Steward", () => recordViewAssessment({ claimId: view, fidelity: "faithful", summary, reasoningTrace: "Kept here.", gaps: null } as any));
  const assess = (node: string, label: string, status: string) =>
    system(async () => {
      await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1 AND sensitivity_label = $2`, [node, label]);
      await rawQuery(`INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, is_current, sensitivity_label) VALUES ($1, $2, 0.8, 'r', true, $3)`, [node, status, label]);
    });
  const change = (releasing: boolean, who = alice) => as(who, { method: "PUT", url: `/private-graphs/${graphId}/gate/views/${view}`, payload: { releasing } });
  const decide = (payload: unknown, who = alice) => as(who, { method: "POST", url: `/private-graphs/${graphId}/gate/views/${view}/decisions`, payload });
  const setMode = async (view_mode: string) => expect((await as(alice, { method: "PUT", url: `/private-graphs/${graphId}/gate`, payload: { view_mode } })).statusCode).toBe(200);

  beforeAll(async () => {
    graphId = (await as(alice, { url: "/private-graphs" })).json().graphs[0].id;
    const made = await viewAt(base, "Our supplier Acme Hydro is late");
    view = made.view;
    mine = made.node;
    known = (await system(() => rawQuery<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ('Reservoirs fell in 2022', 'public') RETURNING id`)))[0]!.id;
    await assess(mine, base, "supported");
    await assess(known, "public", "supported");
    await write({ it: { $node: mine }, theirs: { $node: known } });
  });

  it("is its administrators' alone to start, and offers nothing until the view has been judged", async () => {
    expect((await change(true, bob)).statusCode).toBe(404);
    expect((await as(alice, { method: "PUT", url: `/private-graphs/${graphId}/gate/views/${mine}`, payload: { releasing: true } })).json().code).toBe("VIEW_NOT_FOUND");
    const key = (await as(alice, { method: "POST", url: "/api-keys", payload: { name: "agent", label: base } })).json().key;
    expect((await withKey(key, { method: "PUT", url: `/private-graphs/${graphId}/gate/views/${view}`, payload: { releasing: true } })).statusCode).toBe(403);

    const started = await change(true);
    expect(started.statusCode, started.body).toBe(200);
    expect(started.json()).toMatchObject({ changed: true, view: { releasing: true, standing: "nothing_offered", serving: null } });
    expect((await change(true)).json().changed).toBe(false);
    id = started.json().view.api_url.split("/").pop();
    const read = await anyone(`/released-views/${id}`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ data: null, title: null, history: [] });
    expect(read.body).not.toContain(view);
    expect((await anyone(`/released-views/${id}/schema`)).statusCode).toBe(404);
    expect((await anyone(`/released-views/${view}`)).statusCode).toBe(404);
  });

  it("waits for funds and then for the Redactor, who reads the view with what becomes of it", async () => {
    await judge();
    expect(await followGraphGates()).toMatchObject({ views: 1 });
    expect(await followGraphGates()).toMatchObject({ views: 0 });
    expect(await mineAtGate()).toMatchObject({ standing: "waiting_for_funds" });
    await creditOwls(alice.id, 50 * OWL);
    await followGraphGates();
    expect(await mineAtGate()).toMatchObject({ standing: "with_the_redactor" });
    const page = await redactor("get_page_to_redact");
    expect(JSON.stringify(page)).toContain("the parts go together or not at all");
    expect(JSON.stringify(page.parts)).toContain("Acme Hydro");
    // What everyone reads already goes as its id, and the ids of what only the graph holds go nowhere.
    expect(JSON.stringify(page.parts)).toContain(known);
    expect(JSON.stringify(page.parts)).not.toContain(mine);
    expect(JSON.stringify(page.parts)).not.toContain("Kept here");
  });

  it("is not released with a passage removed, whoever consents, and nothing of it is on the other side", async () => {
    await setMode("redactor");
    const page = await redactor("get_page_to_redact");
    const part = (page.parts as any[]).find((p) => p.text.includes("Acme Hydro")).part;
    expect((await redactor("redact", { part, passage: "Acme Hydro", category: GRAPH_GATE_CATEGORIES[1]!.name, note: "Named only here." })).success).toBe(true);
    expect((await redactor("finish_redaction", { least_sure: [] })).success).toBe(true);
    const at = await mineAtGate();
    expect(at).toMatchObject({ standing: "passages_removed", serving: null });
    expect(at.notes).toMatchObject([{ passage: "Acme Hydro", what: expect.stringContaining("Named only here.") }]);
    const item = await itemNow();
    const consent = await as(alice, { method: "POST", url: "/gate/decisions", payload: { items: [{ item_id: item, decision: "approve" }] } });
    expect(consent.json().refused[0].why).toContain("whole or not at all");
    expect(await system(() => rawQuery(`SELECT 1 FROM received_parts WHERE page_id = $1 AND text IS NOT NULL`, [item]))).toEqual([]);
    const read = (await anyone(`/released-views/${id}`)).json();
    expect(read).toMatchObject({ data: null, history: [{ outcome: "not_released", released_at: null, fingerprint: { root: expect.any(String) } }] });
  });

  it("goes as written once its owner says so, for anyone to read, with each judgment marked as whose it is", async () => {
    expect((await decide({ decision: "release" }, bob)).statusCode).toBe(404);
    const done = await decide({ decision: "release" });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().view).toMatchObject({ standing: "released", serving: { schema_version: 1 } });
    expect((await decide({ decision: "hold" })).json().code).toBe("NOT_AT_THE_GATE");

    const res = await anyone(`/released-views/${id}`);
    const read = res.json();
    expect(read).toMatchObject({
      publisher: expect.stringMatching(/^A private graph \([0-9a-f]{8}\)$/),
      fidelity: "faithful",
      specification: "For our site",
      assessment: "It shows what it says it shows.",
      release: { began: "before the view was first assessed", ended_at: null },
      // The gate is set to the Redactor, and it was a person who let this go against it.
      history: [{ outcome: "released", policy_version: 1, let_go_by: "person", acts: [{ act: "restored", by: "person" }] }],
    });
    expect(read.data.it).toMatchObject({ text: "Our supplier Acme Hydro is late", status: "supported", judged_by: "publisher", url: read.page_url });
    expect(read.data.it.id).toMatch(/^[0-9a-f]{64}$/);
    expect(read.data.theirs).toMatchObject({ id: known, status: "supported", judged_by: "here" });
    for (const secret of [mine, view, graphId, alice.id, base]) expect(res.body).not.toContain(secret);

    const schema = await anyone(`/released-views/${id}/schema`);
    expect(schema.headers["content-type"]).toContain("application/schema+json");
    const matches = new Ajv({ strict: false, validateFormats: false }).compile(schema.json());
    expect(matches(read.data), JSON.stringify(matches.errors)).toBe(true);
    // Its owner is shown the same as anyone, whatever their own graph holds.
    expect((await as(alice, { url: `/released-views/${id}` })).json().data).toEqual(read.data);
  });

  it("shows what everyone reads as it is now, and offers a version again only where the graph's own part of it changed", async () => {
    await assess(known, "public", "contradicted");
    expect((await anyone(`/released-views/${id}`)).json().data.theirs.status).toBe("contradicted");
    expect(await followGraphGates()).toMatchObject({ views: 0 });

    await setMode("person");
    await assess(mine, base, "contradicted");
    expect(await followGraphGates()).toMatchObject({ views: 1 });
    expect((await redactor("finish_redaction", { least_sure: [] })).success).toBe(true);
    expect(await mineAtGate()).toMatchObject({ standing: "waiting_on_you", serving: { revision: 2 } });
    // The gate's own routes, which Review and Boundaries read, show it to its administrator as a view.
    const gate = ((await as(alice, { url: "/gates" })).json().gates as any[]).find((g) => g.graph_id === graphId && g.from === base);
    expect(gate).toMatchObject({ views_released: 1, starting_positions: { proposal: "redactor", view: "person" }, flow_in_words: expect.stringContaining("One view of the graph is released") });
    const queued = ((await as(alice, { url: "/gate/queue" })).json().items as any[]).filter((i) => i.gate_id === gate.gate_id);
    expect(queued.length).toBeGreaterThan(1);
    expect(queued[0]).toMatchObject({ kind_of_thing: "view", from_in_words: "your graph", title_as_it_would_be_released: expect.any(String) });
    expect((await as(alice, { url: `/private-graphs/${graphId}/gate` })).json().gate.boundaries.find((b: any) => b.label === base).view_mode).toBe("person");
    expect((await anyone(`/released-views/${id}`)).json().data.it.status).toBe("supported");
    // A later version takes the place of one nobody has decided.
    await assess(mine, base, "unsupported");
    expect(await followGraphGates()).toMatchObject({ views: 1 });
    expect((await anyone(`/released-views/${id}`)).json().history.map((h: any) => h.outcome)).toEqual(["not_released", "replaced", "released"]);
    expect((await redactor("finish_redaction", { least_sure: [] })).success).toBe(true);
    const held = await decide({ decision: "hold", reason: "timing" });
    expect(held.json().view).toMatchObject({ standing: "held", notes: [{ part: "the whole view" }] });
    expect((await decide({ decision: "release" })).json().view).toMatchObject({ standing: "released" });
    expect((await anyone(`/released-views/${id}`)).json().data.it.status).toBe("unsupported");
  });

  it("carries the graph's own judgment of a node everyone reads as the graph's, and goes at once where the gate is open", async () => {
    await setMode("open");
    await assess(known, base, "supported");
    expect(await followGraphGates()).toMatchObject({ views: 1 });
    const read = (await anyone(`/released-views/${id}`)).json();
    expect(read.data.theirs).toMatchObject({ id: known, status: "supported", judged_by: "publisher", url: expect.stringContaining(`/claims/${known}`) });
    expect(read.history[0]).toMatchObject({ outcome: "released", decided: [{ the_gate: "open" }], let_go_by: "setting", acts: [] });
  });

  it("goes on serving a schema version after a later one replaces it", async () => {
    await write({ it: { $node: mine } }, { json_schema: { ...SCHEMA, required: ["it"] }, schema_reason: "It is always there." });
    // Written and not judged since: not a version to release.
    expect(await followGraphGates()).toMatchObject({ views: 0 });
    await judge("Judged again.");
    expect(await followGraphGates()).toMatchObject({ views: 1 });
    expect((await anyone(`/released-views/${id}`)).json()).toMatchObject({ schema_version: 2, superseded: null, assessment: "Judged again." });
    expect((await anyone(`/released-views/${id}?version=1`)).json()).toMatchObject({ schema_version: 1, superseded: { by_version: 2, current_version: 2 }, data: { theirs: { id: known } } });
    expect((await anyone(`/released-views/${id}/schema?version=1`)).json().required).toBeUndefined();
    expect((await anyone(`/released-views/${id}?version=3`)).statusCode).toBe(404);
  });

  it("stopped, releases nothing later and goes on serving what went", async () => {
    expect((await change(false)).json()).toMatchObject({ changed: true, view: { releasing: false } });
    await assess(mine, base, "supported");
    expect(await followGraphGates()).toMatchObject({ views: 0 });
    const read = (await anyone(`/released-views/${id}`)).json();
    expect(read).toMatchObject({ schema_version: 2, release: { ended_at: expect.any(String) }, data: { it: { status: "unsupported" } } });
    const log = (await as(alice, { url: `/private-graphs/${graphId}/log` })).json().entries.map((e: any) => e.event);
    expect(log).toEqual(expect.arrayContaining(["graph_view_release_started", "graph_view_release_ended"]));
  });
});
