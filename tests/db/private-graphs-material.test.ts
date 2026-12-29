/**
 * Filing into a private graph on an open graph (docs/private-graphs.md, "On
 * an open graph"), against the real app started with PRIVATE_GRAPHS on, the
 * real tables and the database's own enforcement.
 *
 *  - A request that names no label files at `public`, as it always has.
 *  - A signed-in person names a label of their graph, and what they file
 *    (a proposed node, a source) is at that label and read by them alone.
 *  - Nobody names a label they do not read: another person, the owner's own
 *    API key, a request with no credential. The refusal is the same for a
 *    label that does not exist.
 *  - A request about a row already in the graph works at that row's label,
 *    and work on a public node can be ordered at the graph's label.
 *  - A key or an MCP connection made at a label of the graph works there
 *    for everything it does, and writes nothing to the public graph. One
 *    made at `public` is as it always was.
 *  - A graph's label starts cleared for the providers the host has set up,
 *    and the graph's administrator narrows the list.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "private-graphs-material-web-tier-key";

vi.hoisted(() => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_open_material`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  process.env.PRIVATE_GRAPHS = "on";
  process.env.API_KEYS = "private-graphs-material-web-tier-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROVIDER_LABELS;
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import { LABEL_MESSAGES } from "../../src/server/plugins/request-label.js";
import { describeProviders, knownProviderNames } from "../../src/provider-labels.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { graphConnectionNote } from "../../src/mcp/server.js";
import { createApiKey } from "../../src/services/api-key-service.js";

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

const labelOf = async (table: string, id: string): Promise<string | undefined> =>
  (await system(() => rawQuery<{ sensitivity_label: string }>(`SELECT sensitivity_label FROM ${table} WHERE id = $1`, [id])))[0]
    ?.sensitivity_label;

async function claimAt(label: string, text: string): Promise<string> {
  const [row] = await system(() =>
    rawQuery<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [text, label])
  );
  return row!.id;
}

let baseUrl: string;

async function connect(headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers } });
  const client = new Client({ name: "private-graphs-material-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

function toolJson(result: { content?: unknown }): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0]!.text);
}

let alice: Person;
let bob: Person;
let graphId: string;
let base: string;
let publicClaim: string;
let aliceClaim: string;

beforeAll(async () => {
  setNoContextSessionForTests(null);
  resetProviderClearanceForTests();
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  alice = await signIn("material-alice");
  bob = await signIn("material-bob");
  publicClaim = await claimAt("public", `Anyone reads this ${randomUUID()}.`);
});

afterAll(async () => {
  await app?.close();
  await system(async () => {
    const labels = (await rawQuery<{ name: string }>(`SELECT name FROM labels WHERE graph_id IS NOT NULL`)).map((l) => l.name);
    for (const table of ["assessment_orders", "contributions", "sources", "claims"]) {
      await rawQuery(`DELETE FROM ${table} WHERE sensitivity_label = ANY($1::text[])`, [labels]).catch(() => undefined);
    }
    await rawQuery(`DELETE FROM api_keys WHERE work_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM administrative_events WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM provider_clearances WHERE label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM label_reads WHERE label = ANY($1::text[])`, [labels]);
    await rawQuery(`UPDATE private_graphs SET base_label = NULL`);
    await rawQuery(`DELETE FROM gate_settings WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM gates WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM redaction_policies WHERE from_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM labels WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM parties WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM private_graphs`);
  });
  setNoContextSessionForTests({ role: "owner", label: "public" });
});

describe("before the person has a graph", () => {
  it("files at public when no label is named, and refuses any other label", async () => {
    const res = await as(alice, { method: "POST", url: "/claims/propose", payload: { claim: `Public by default ${randomUUID()}` } });
    expect(res.statusCode, res.body).toBe(202);
    expect(await labelOf("contributions", res.json().contribution.id)).toBe("public");

    const named = await as(alice, { method: "POST", url: "/claims/propose", payload: { claim: "Somewhere else.", label: "no-such-label" } });
    expect(named.statusCode).toBe(403);
    expect(named.json()).toMatchObject({ code: "LABEL_NOT_READABLE", error: LABEL_MESSAGES.notYours("no-such-label", []) });
  });
});

describe("filing into your own graph", () => {
  it("starts the graph's label cleared for the providers the host has set up", async () => {
    const made = await as(alice, { method: "POST", url: "/private-graphs", payload: {} });
    expect(made.statusCode, made.body).toBe(201);
    graphId = made.json().graph.id;
    base = made.json().graph.base_label;
    const view = await as(alice, { url: `/private-graphs/${graphId}` });
    // What this process has set up, whatever else its environment configures.
    expect(view.json().graph.labels[0].providers).toEqual(
      describeProviders().filter((p) => p.configured).map((p) => p.name)
    );
    expect(view.json().graph.labels[0].providers).toEqual(expect.arrayContaining(["anthropic", "web_pages"]));
  });

  it("files a proposed node and a source at the label named, read by the person alone", async () => {
    const proposed = await as(alice, { method: "POST", url: "/claims/propose", payload: { claim: `Mine alone ${randomUUID()}`, label: base } });
    expect(proposed.statusCode, proposed.body).toBe(202);
    const contribution = proposed.json().contribution.id as string;
    expect(await labelOf("contributions", contribution)).toBe(base);
    expect((await as(alice, { url: `/contributions/${contribution}` })).statusCode).toBe(200);
    expect((await as(bob, { url: `/contributions/${contribution}` })).statusCode).toBe(404);
    expect((await app.inject({ url: `/contributions/${contribution}` })).statusCode).toBe(404);

    // Submitting a source is charged for here, at any label.
    await system(() => rawQuery(`INSERT INTO owl_ledger (user_id, amount_micro_usd, reason) VALUES ($1, 100000000, 'purchase')`, [alice.id]));
    const source = await as(alice, {
      method: "POST",
      url: "/sources",
      payload: { url: `https://example.org/material/${randomUUID()}`, title: "A memo", content: "The memo's text.", label: base },
    });
    expect(source.statusCode, source.body).toBe(202);
    expect(await labelOf("sources", source.json().source_id)).toBe(base);
    expect(await labelOf("contributions", source.json().contribution_id)).toBe(base);
    expect((await as(bob, { url: `/sources/${source.json().source_id}` })).statusCode).toBe(404);

    // And still public where she names nothing, or names it.
    for (const payload of [{}, { label: "public" }]) {
      const open = await as(alice, { method: "POST", url: "/claims/propose", payload: { claim: `Public ${randomUUID()}`, ...payload } });
      expect(open.statusCode, open.body).toBe(202);
      expect(await labelOf("contributions", open.json().contribution.id)).toBe("public");
    }
  });

  it("refuses the label to anyone who does not read it, in the words used for a label that does not exist", async () => {
    const payload = { claim: "Into someone else's graph.", label: base };
    const other = await as(bob, { method: "POST", url: "/claims/propose", payload });
    expect(other.statusCode).toBe(403);
    expect(other.json().error).toBe(LABEL_MESSAGES.notYours(base, []));
    const missing = await as(bob, { method: "POST", url: "/claims/propose", payload: { ...payload, label: "no-such-label" } });
    expect(missing.json().error).toBe(LABEL_MESSAGES.notYours("no-such-label", []));

    // The owner's own key was made at no label, and files at public alone.
    const key = await createApiKey({ userId: alice.id, name: "dbtest material alice's script" });
    const withKey = await app.inject({ method: "POST", url: "/claims/propose", headers: { "x-api-key": key.plaintext }, payload });
    expect([withKey.statusCode, withKey.json().code]).toEqual([403, "LABEL_NOT_READABLE"]);
    // Alice herself, naming a label that is not hers.
    const wrong = await as(alice, { method: "POST", url: "/claims/propose", payload: { ...payload, label: "no-such-label" } });
    expect(wrong.json().error).toBe(LABEL_MESSAGES.notYours("no-such-label", [base]));
  });

  it("works on a row of the graph at that row's label, and on a public node at the graph's label when asked", async () => {
    aliceClaim = await claimAt(base, `Alice's own node ${randomUUID()}.`);
    const mine = await as(alice, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: aliceClaim, contribution_type: "challenge", content: "A challenge to my own node." },
    });
    expect(mine.statusCode, mine.body).toBe(201);
    expect(await labelOf("contributions", mine.json().contribution.id)).toBe(base);

    // Bob does not read the node: the route's own answer, as for an id that names nothing.
    const theirs = await as(bob, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: aliceClaim, contribution_type: "challenge", content: "A challenge." },
    });
    const none = await as(bob, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: randomUUID(), contribution_type: "challenge", content: "A challenge." },
    });
    expect(theirs.statusCode).toBe(404);
    expect(theirs.json()).toEqual(none.json());

    // A contribution to a public node is public, and a label named beside it is refused.
    const open = await as(alice, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: publicClaim, contribution_type: "challenge", content: "A public challenge." },
    });
    expect(open.statusCode, open.body).toBe(201);
    expect(await labelOf("contributions", open.json().contribution.id)).toBe("public");
    const beside = await as(alice, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: publicClaim, contribution_type: "challenge", content: "A challenge.", label: base },
    });
    expect([beside.statusCode, beside.json().code]).toEqual([400, "LABEL_FOLLOWS_ROW"]);
  });
});

describe("a key or an MCP connection made at a label of the graph", () => {
  let graphKey: string;

  it("is made by the person from their session, and by nobody at a label they do not read", async () => {
    const made = await as(alice, { method: "POST", url: "/api-keys", payload: { name: "dbtest alice's agent", label: base } });
    expect(made.statusCode, made.body).toBe(201);
    expect(made.json().label).toBe(base);
    graphKey = made.json().key;
    const theirs = await as(bob, { method: "POST", url: "/api-keys", payload: { name: "dbtest bob's reach", label: base } });
    expect([theirs.statusCode, theirs.json().code]).toEqual([403, "LABEL_NOT_READABLE"]);
    // Naming nothing makes a key for the public graph, which says no label.
    const open = await as(alice, { method: "POST", url: "/api-keys", payload: { name: "dbtest alice's public key" } });
    expect(open.statusCode, open.body).toBe(201);
    expect(open.json().label).toBeUndefined();
    expect((await app.inject({ url: `/claims/${aliceClaim}`, headers: { "x-api-key": open.json().key } })).statusCode).toBe(404);
  });

  it("reads the graph and the public graph, files at its label, and writes nothing public", async () => {
    const withKey = (request: { method?: string; url: string; payload?: unknown }) =>
      app.inject({
        method: (request.method ?? "GET") as "GET",
        url: request.url,
        headers: { "x-api-key": graphKey },
        ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
      });
    expect((await withKey({ url: `/claims/${aliceClaim}` })).statusCode).toBe(200);
    expect((await withKey({ url: `/claims/${publicClaim}` })).statusCode).toBe(200);

    const proposed = await withKey({ method: "POST", url: "/claims/propose", payload: { claim: `From my agent ${randomUUID()}` } });
    expect(proposed.statusCode, proposed.body).toBe(202);
    expect(await labelOf("contributions", proposed.json().contribution.id)).toBe(base);
    const named = await withKey({ method: "POST", url: "/claims/propose", payload: { claim: "Made public.", label: "public" } });
    expect([named.statusCode, named.json().code]).toEqual([400, "LABEL_FIXED"]);

    const mine = await withKey({
      method: "POST",
      url: "/contributions",
      payload: { claim_id: aliceClaim, contribution_type: "challenge", content: "My agent's challenge." },
    });
    expect(mine.statusCode, mine.body).toBe(201);
    expect(await labelOf("contributions", mine.json().contribution.id)).toBe(base);
    const open = await withKey({
      method: "POST",
      url: "/contributions",
      payload: { claim_id: publicClaim, contribution_type: "challenge", content: "Text read in the graph." },
    });
    expect([open.statusCode, open.json().code]).toEqual([409, "LABEL_MISMATCH"]);
  });

  it("tells an MCP client its label up front and holds its tools to it", async () => {
    const client = await connect({ Authorization: `Bearer ${graphKey}` });
    expect(client.getInstructions()).toContain(graphConnectionNote(base));
    const read = await client.callTool({ name: "get_claim", arguments: { claim_id: aliceClaim } });
    expect(read.isError, JSON.stringify(read.content)).toBeFalsy();
    const proposed = toolJson(await client.callTool({ name: "propose_claim", arguments: { claim: `Over MCP ${randomUUID()}` } }));
    expect(await labelOf("contributions", (proposed.contribution as { id: string }).id)).toBe(base);
    const own = toolJson(
      await client.callTool({
        name: "submit_contribution",
        arguments: { claim_id: aliceClaim, contribution_type: "challenge", content: "A challenge over MCP." },
      })
    );
    expect(await labelOf("contributions", (own.contribution as { id: string }).id)).toBe(base);
    const open = await client.callTool({
      name: "submit_contribution",
      arguments: { claim_id: publicClaim, contribution_type: "challenge", content: "Text read in the graph." },
    });
    expect(open.isError).toBe(true);
    expect(JSON.stringify(open.content)).toContain("LABEL_MISMATCH");
    await client.close();

    // A connection made for the public graph is told nothing of labels.
    const key = await createApiKey({ userId: alice.id, name: "dbtest material alice's public agent" });
    const plain = await connect({ Authorization: `Bearer ${key.plaintext}` });
    expect(plain.getInstructions()).not.toContain("private graph kept for them");
    await plain.close();
  });

  it("is refused once its person no longer reads the label", async () => {
    // Bob is granted nothing in Alice's graph, so a key of his at her label reads nothing and is refused.
    const { createApiKey: make } = await import("../../src/services/api-key-service.js");
    const stale = await make({ userId: bob.id, name: "dbtest bob's stale key", workLabel: base });
    const res = await app.inject({ url: `/claims/${publicClaim}`, headers: { "x-api-key": stale.plaintext } });
    expect([res.statusCode, res.json().code]).toEqual([403, "CREDENTIAL_LABEL_NOT_READABLE"]);
  });
});

describe("the providers a graph's label is cleared for", () => {
  it("are narrowed by the graph's administrator, and by nobody else", async () => {
    const url = `/private-graphs/${graphId}/labels/${base}/providers`;
    expect((await as(bob, { method: "PUT", url, payload: { providers: [] } })).statusCode).toBe(404);
    const unknown = await as(alice, { method: "PUT", url, payload: { providers: ["no-such-provider"] } });
    expect([unknown.statusCode, unknown.json().code]).toEqual([422, "UNKNOWN_PROVIDER"]);
    const set = await as(alice, { method: "PUT", url, payload: { providers: ["anthropic"] } });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toEqual({ label: base, providers: ["anthropic"] });
    const view = await as(alice, { url: `/private-graphs/${graphId}` });
    const cleared = view.json().graph.labels[0].providers as string[];
    // Sorted as the deployment lists its providers.
    expect(cleared).toEqual(knownProviderNames().filter((p) => p === "anthropic"));
    const log = await as(alice, { url: `/private-graphs/${graphId}/log` });
    expect(log.json().entries[0]).toMatchObject({ event: "provider_clearance_set" });
  });
});

describe("your graph", () => {
  it("gathers what a person added, what their graph's labels hold and what changed, and shows nobody another's", async () => {
    // A contribution of Alice's on her own node, and a judgment of it since.
    await system(async () => {
      await rawQuery(
        `INSERT INTO contributions (claim_id, contributor_id, contribution_type, content, sensitivity_label)
         VALUES ($1, $2, 'evidence', 'What the memo says.', $3)`,
        [aliceClaim, alice.id, base]
      );
      await rawQuery(
        `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, is_current, assessed_at, sensitivity_label)
         VALUES ($1, 'supported', 0.7, 'r', true, now() - interval '1 minute', $2)`,
        [aliceClaim, base]
      );
    });

    const hers = await as(alice, { url: "/users/me/graph" });
    expect(hers.statusCode, hers.body).toBe(200);
    const mine = hers.json();
    expect(mine.graphs).toHaveLength(1);
    expect(mine.may_make_graph).toBe(false);
    const label = mine.graphs[0].labels[0];
    expect(label).toMatchObject({ name: base, is_base: true });
    expect(label.nodes).toBeGreaterThanOrEqual(1);
    expect(label.sources).toBeGreaterThanOrEqual(1);
    expect(mine.added.nodes).toBeGreaterThanOrEqual(3);
    expect(mine.added.sources).toBe(1);
    expect(mine.added.contributions).toBeGreaterThanOrEqual(1);
    expect(mine.material).toHaveLength(1);
    expect(mine.material[0]).toMatchObject({ kind: "propose_source", label: base, source_title: "A memo" });
    expect(mine.recent[0]).toMatchObject({ kind: "evidence", claim_id: aliceClaim, label: base });
    expect(mine.changes.following).toBeGreaterThanOrEqual(1);
    expect(mine.changes.changes.map((c: { claim_id: string }) => c.claim_id)).toContain(aliceClaim);
    expect(mine.connections.api_keys.map((k: { label: string }) => k.label)).toContain(base);

    // Bob has added nothing and belongs to no graph: the same read, empty.
    const his = (await as(bob, { url: "/users/me/graph" })).json();
    expect(his.graphs).toEqual([]);
    expect(his.may_make_graph).toBe(true);
    expect(his.added).toEqual({ nodes: 0, sources: 0, contributions: 0, pending: 0 });
    expect(his.changes.changes).toEqual([]);
    expect(JSON.stringify(his)).not.toContain(aliceClaim);

    // A key of Alice's made at `public` reads what she added, less the rows at her graph's label.
    const open = await createApiKey({ userId: alice.id, name: "dbtest alice's public key" });
    const keyed = (await app.inject({ url: "/users/me/graph", headers: { "x-api-key": open.plaintext } })).json();
    expect(keyed.material).toEqual([]);
    expect(JSON.stringify(keyed)).not.toContain(aliceClaim);

    expect((await app.inject({ url: "/users/me/graph" })).statusCode).toBe(401);
  });
});
