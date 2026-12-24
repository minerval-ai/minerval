/**
 * Private graphs on an open graph (docs/private-graphs.md, "On an open
 * graph"), against the real app with READS at its starting value, the real
 * tables and the database's own enforcement.
 *
 *  - No graph is made until PRIVATE_GRAPHS says so.
 *  - A signed-in person makes their graph and reads it from their session.
 *    Nobody else does: not a reader with no credential, not another person,
 *    not the owner's own API key.
 *  - Anyone still reads what is public, with and without a credential, and
 *    a refused credential is refused by the route's own guard as before.
 *  - A person acting as an organization reads what they read as themselves.
 *  - What a graph's label does not make private: the mirror feed's
 *    published set leaves the graph's rows out and is not refused, a run
 *    at `public` is sent the messages it was sent before and fetches from
 *    any host, and a run at the graph's label is held to the list of hosts
 *    and told its label.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "private-graphs-open-web-tier-key";

vi.hoisted(() => {
  // A database of its own (tests/db/urls.ts): an open graph defines no label
  // of its own, and the suite's shared database keeps the labels other files define.
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_open_graph`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  delete process.env.PRIVATE_GRAPHS;
  process.env.API_KEYS = "private-graphs-open-web-tier-key";
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

// No model is called: the one turn a run takes is scripted here.
const provider = vi.hoisted(() => ({ completeWithTools: vi.fn() }));
vi.mock("../../src/llm/providers/index.js", async (orig) => ({
  ...(await orig<typeof import("../../src/llm/providers/index.js")>()),
  getAdapter: () => ({ name: "anthropic", completeWithTools: provider.completeWithTools }),
}));

import { currentReadClearance, rawQuery, withTransaction } from "../../src/db/client.js";
import { agentWorkGate } from "../../src/preflight.js";
import { getClaimToolDefinition } from "../../src/llm/tools/graph-read-tools.js";
import { oneLabelOnly } from "../../src/services/judgment-version-service.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { loadConfig } from "../../src/config.js";
import { toolUseLoop } from "../../src/llm/client.js";
import { MODELS } from "../../src/llm/models.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import { runAtLabel, withAgent } from "../../src/llm/usage-context.js";
import { createApiKey } from "../../src/services/api-key-service.js";
import { fetchListInForce, sessionListInForce } from "../../src/services/egress-hosts.js";
import { privateMaterialHeld } from "../../src/services/label-service.js";
import { freshStoredClearance } from "../../src/services/provider-clearance-service.js";
import { buildPublishedSets } from "../../src/services/mirror-feed-service.js";

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and removes rows at every label.", fn);
const config = loadConfig() as unknown as { privateGraphs: string };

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

function as(person: Person, request: { method?: string; url: string; payload?: unknown; headers?: Record<string, string> }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": person.externalId, ...request.headers },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

async function claimAt(label: string, text: string): Promise<string> {
  const [row] = await system(() =>
    rawQuery<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [text, label])
  );
  return row!.id;
}

/** The first message a run of one turn is sent, as text. */
async function firstMessageOf(label: string): Promise<string> {
  const sent: string[] = [];
  provider.completeWithTools.mockImplementation(async (req: { model: string; messages: unknown[] }) => {
    sent.push(JSON.stringify(req.messages[0]));
    return { content: "", model: req.model, usage: { inputTokens: 1, outputTokens: 1 }, stopReason: "end_turn", toolUses: [], rawContent: [] };
  });
  await runAtLabel(label, "a test's run", () =>
    withAgent("steward", () =>
      toolUseLoop({
        model: MODELS.sonnet,
        initialMessages: [{ role: "user", content: "Assess the claim." }],
        tools: [],
        executeTool: async () => "",
      })
    )
  );
  return sent[0] ?? "";
}

const SECRET = `the tide table ${randomUUID()}`;
const PUBLIC_TEXT = `Anyone reads this ${randomUUID()}.`;

let alice: Person;
let bob: Person;
let base: string;
let graphId: string;
let aliceClaim: string;
let publicClaim: string;
let organization: string;
let before: string;
let servedBefore: string;
let toolBefore: string;

beforeAll(async () => {
  // As in a deployment: work with nothing in context reads `public` alone.
  setNoContextSessionForTests(null);
  resetProviderClearanceForTests();
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
  alice = await signIn("open-alice");
  bob = await signIn("open-bob");
  publicClaim = await claimAt("public", PUBLIC_TEXT);
});

afterAll(async () => {
  await app?.close();
  await system(async () => {
    const labels = (await rawQuery<{ name: string }>(`SELECT name FROM labels WHERE graph_id IS NOT NULL`)).map((l) => l.name);
    await rawQuery(`DELETE FROM claims WHERE sensitivity_label = ANY($1::text[]) OR id = $2`, [labels, publicClaim]);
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
    if (organization) await rawQuery(`DELETE FROM organization_members WHERE organization_id = $1`, [organization]);
  });
  setNoContextSessionForTests({ role: "owner", label: "public" });
});

describe("before any graph exists", () => {
  it("serves the private-graph routes to a signed-in account, and makes no graph until the setting says so", async () => {
    // What a run at `public` is sent, to compare with what it is sent once a graph exists.
    before = await firstMessageOf("public");
    expect(before).not.toContain("This run's label");
    servedBefore = (await app.inject({ url: `/claims/${publicClaim}` })).body;
    toolBefore = getClaimToolDefinition().description ?? "";

    expect((await app.inject({ url: "/private-graphs" })).statusCode).toBe(401);
    const none = await as(alice, { url: "/private-graphs" });
    expect([none.statusCode, none.json().graphs]).toEqual([200, []]);
    const refused = await as(alice, { method: "POST", url: "/private-graphs", payload: {} });
    expect([refused.statusCode, refused.json().code]).toEqual([403, "PRIVATE_GRAPHS_OFF"]);
    expect(await system(() => rawQuery(`SELECT 1 FROM private_graphs`))).toEqual([]);
  });
});

describe("a person's graph on an open graph", () => {
  it("is made from their session once PRIVATE_GRAPHS is on, and read by them alone", async () => {
    config.privateGraphs = "on";
    const made = await as(alice, { method: "POST", url: "/private-graphs", payload: {} });
    expect(made.statusCode, made.body).toBe(201);
    graphId = made.json().graph.id;
    base = made.json().graph.base_label;
    aliceClaim = await claimAt(base, `Alice holds that ${SECRET}.`);

    const mine = await as(alice, { url: `/claims/${aliceClaim}` });
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.body).toContain(SECRET);
    const listed = await as(alice, { url: "/private-graphs" });
    expect(listed.json().graphs[0].labels.map((l: { name: string }) => l.name)).toEqual([base]);

    // No credential, another person, and the owner's own key: none reads it.
    expect((await app.inject({ url: `/claims/${aliceClaim}` })).statusCode).toBe(404);
    expect((await as(bob, { url: `/claims/${aliceClaim}` })).statusCode).toBe(404);
    const key = await createApiKey({ userId: alice.id, name: "dbtest open alice's script" });
    expect((await app.inject({ url: `/claims/${aliceClaim}`, headers: { "x-api-key": key.plaintext } })).statusCode).toBe(404);
    expect((await as(bob, { url: `/private-graphs/${graphId}` })).statusCode).toBe(404);

    // A search for its words finds nothing for anyone else.
    for (const reader of [undefined, bob]) {
      const url = `/claims?limit=100`;
      const res = reader ? await as(reader, { url }) : await app.inject({ url });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain(SECRET);
    }
  });

  it("leaves what is public as it was, for everyone, and a refused credential to the route's own guard", async () => {
    for (const res of [
      await app.inject({ url: `/claims/${publicClaim}` }),
      await as(alice, { url: `/claims/${publicClaim}` }),
      await as(bob, { url: `/claims/${publicClaim}` }),
      // A session for an account nobody provisioned: an open read serves it as it serves anyone.
      await app.inject({ url: `/claims/${publicClaim}`, headers: { "x-api-key": SERVICE_KEY, "x-acting-user": "oidc:nobody-provisioned" } }),
    ]) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toContain(PUBLIC_TEXT);
    }
    // A guarded route refuses the same session in its own words.
    const guarded = await app.inject({ url: "/private-graphs", headers: { "x-api-key": SERVICE_KEY, "x-acting-user": "oidc:nobody-provisioned" } });
    expect([guarded.statusCode, guarded.json().code]).toEqual([401, "UNKNOWN_ACTING_USER"]);
    // A person with no graph carries no standing and reads what anyone reads.
    expect((await as(bob, { url: "/users/me" })).statusCode).toBe(200);
  });

  it("is not read by a member acting as an organization beyond what they read as themselves", async () => {
    const [org] = await system(() =>
      rawQuery<{ id: string }>(`INSERT INTO contributors (display_name, kind) VALUES ($1, 'organization') RETURNING id`, [
        `dbtest open org ${randomUUID()}`,
      ])
    );
    organization = org!.id;
    await system(() =>
      rawQuery(`INSERT INTO organization_members (organization_id, account_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [
        organization,
        alice.id,
        bob.id,
      ])
    );
    const made = await as(alice, { method: "POST", url: "/private-graphs", payload: { owner_id: organization } });
    expect(made.statusCode, made.body).toBe(201);
    const orgBase = made.json().graph.base_label as string;
    const board = await as(alice, { method: "POST", url: `/private-graphs/${made.json().graph.id}/labels`, payload: { name: "board", description: "The board's." } });
    expect(board.statusCode, board.body).toBe(201);
    const shared = await claimAt(orgBase, `The organization holds ${randomUUID()}.`);
    const boards = await claimAt(board.json().label.name, `The board holds ${randomUUID()}.`);

    const acting = { "x-acting-organization": organization };
    for (const person of [alice, bob]) {
      expect((await as(person, { url: `/claims/${shared}` })).statusCode).toBe(200);
      expect((await as(person, { url: `/claims/${shared}`, headers: acting })).statusCode).toBe(200);
      expect((await as(person, { url: `/claims/${boards}` })).statusCode).toBe(404);
      expect((await as(person, { url: `/claims/${boards}`, headers: acting })).statusCode).toBe(404);
      // Nor their own graph's less: Alice still reads hers while acting for the organization.
    }
    expect((await as(alice, { url: `/claims/${aliceClaim}`, headers: acting })).statusCode).toBe(200);
    expect((await as(bob, { url: `/claims/${aliceClaim}`, headers: acting })).statusCode).toBe(404);
  });
});

describe("what a graph's label does not make private", () => {
  it("is the deployment: only work at the graph's label holds private material", async () => {
    expect(await privateMaterialHeld("public")).toEqual({ deployment: false, work: false });
    expect(await privateMaterialHeld(base)).toEqual({ deployment: false, work: true });
    expect(await privateMaterialHeld(null)).toEqual({ deployment: false, work: false });
  });

  it("serves a public reader, offers a public run its tools and opens the agent work gate as before any graph existed", async () => {
    expect((await app.inject({ url: `/claims/${publicClaim}` })).body).toBe(servedBefore);
    expect(await as(bob, { url: `/claims/${publicClaim}` }).then((r) => r.body)).toBe(servedBefore);
    const run = <T>(label: string, fn: () => T) => runAtLabel(label, "a test's run", () => withAgent("steward", fn));
    expect(run("public", () => getClaimToolDefinition().description)).toBe(toolBefore);
    expect(run("public", () => oneLabelOnly())).toBe(true);
    expect(run(base, () => oneLabelOnly())).toBe(false);
    expect(run(base, () => getClaimToolDefinition().description)).not.toBe(toolBefore);
    // An open graph that holds accounts' graphs is not a private deployment: its agents' work is not held to the preflight.
    expect(await agentWorkGate()).toEqual({ open: true, holdsPrivate: false, failed: [] });
    // Nor does a public caller's SQL say anything of labels.
    expect(await currentReadClearance()).toBeNull();
    expect(await run(base, () => currentReadClearance())).toContain(base);
  });

  it("leaves the graph's rows out of what the mirror feed may publish, and publishes the rest", async () => {
    const published = await system(() =>
      withTransaction(async (tx) => {
        await buildPublishedSets(tx);
        return tx.query<{ row_key: string }>(`SELECT row_key FROM mirror_pub_claims WHERE row_key = ANY($1::text[])`, [
          [aliceClaim, publicClaim],
        ]);
      })
    );
    expect(published.map((r) => r.row_key)).toEqual([publicClaim]);
  });

  it("holds a session's container at the graph's label to the list of hosts, and no agent's fetch, tells a run there its label, and changes nothing for a run at public", async () => {
    const run = <T>(label: string, fn: () => Promise<T>) => runAtLabel(label, "a test's run", () => withAgent("steward", fn));
    expect(await run("public", sessionListInForce)).toBe(false);
    expect(await run(base, sessionListInForce)).toBe(true);
    expect(await run(base, async () => fetchListInForce())).toBe(false);

    expect(await firstMessageOf("public")).toBe(before);
    // The graph's label starts with no provider cleared here: `public` needs none stored, so there was nothing to copy.
    await system(() => rawQuery(`INSERT INTO provider_clearances (provider, label) VALUES ('anthropic', $1)`, [base]));
    await freshStoredClearance(0);
    const told = await firstMessageOf(base);
    expect(told).toContain("This run's label");
    expect(told).toContain(base);
  });
});
