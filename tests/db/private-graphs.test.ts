/**
 * Private graphs (src/services/private-graph-service.ts,
 * docs/private-graphs.md), against the real app, the real tables and the
 * database's own enforcement, in a members-only deployment that holds two
 * people's graphs and an organization's.
 *
 *  - A person makes their graph and reads it; nobody else does, the
 *    deployment's administrator included.
 *  - Every GET route the app serves is asked as the second owner and as the
 *    administrator, and none answers with a word of the first owner's
 *    graph, the name of a label of it, or what its people call that label.
 *  - The administrator's own routes treat a graph's label as one the
 *    deployment does not define: no grant at it, no pair with it, no
 *    providers set for it, no boundary with it.
 *  - A graph's administrator defines labels in it and grants reading at
 *    them; the grant reaches the account it names and is taken back.
 *  - An organization's graph: its admins administer, its members read the
 *    base label, and a member who is removed stops reading.
 *  - The database refuses, on the owner's connection too, a pair between
 *    two graphs and a boundary with a graph's label.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "private-graphs-web-tier-key";
const FIRST_ADMINISTRATOR = "oidc:dbtest-private-graphs-admin";

vi.hoisted(() => {
  process.env.READS = "members";
  process.env.API_KEYS = "private-graphs-web-tier-key";
  process.env.FIRST_ADMINISTRATOR = "oidc:dbtest-private-graphs-admin";
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import { withSystemClearance } from "../../src/db/clearance.js";
import { createApiKey } from "../../src/services/api-key-service.js";
import { resolveStanding } from "../../src/services/permission-service.js";
import { pgCode } from "./helpers.js";

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and removes rows at every label.", fn);

let app: FastifyInstance;

interface Person {
  id: string;
  externalId: string;
}

async function signIn(name: string, externalId = `oidc:${name}-${randomUUID()}`): Promise<Person> {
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

interface Graph {
  id: string;
  base_label: string;
  you_administer: boolean;
  labels: Array<{ name: string; local_name: string; reads: string[]; is_base: boolean }>;
}

async function makeGraph(person: Person, ownerId?: string): Promise<Graph> {
  const res = await as(person, { method: "POST", url: "/private-graphs", payload: ownerId ? { owner_id: ownerId } : {} });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().graph;
}

/** A claim at a label, written as the tables' owner. */
async function claimAt(label: string, text: string): Promise<string> {
  const [row] = await system(() =>
    rawQuery<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [text, label])
  );
  return row!.id;
}

const SECRET = `the reservoir figure ${randomUUID()}`;
const BOARD_SECRET = `the board minute ${randomUUID()}`;
const LOCAL_NAME = "zebra-ledger";

let admin: Person;
let alice: Person;
let bob: Person;
let aliceGraph: Graph;
let bobGraph: Graph;
let aliceClaim: string;
let zebra: string;
let zebraClaim: string;
const made: { graphs: string[]; organizations: string[] } = { graphs: [], organizations: [] };

/** The parties there before this file ran: signing the first administrator in makes the organization's own, which is removed with the rest. */
let partiesBefore: string[] = [];

beforeAll(async () => {
  await rawQuery(`DELETE FROM administrative_events`);
  await rawQuery(`DELETE FROM permission_grants`);
  partiesBefore = (await rawQuery<{ id: string }>(`SELECT id FROM parties`)).map((p) => p.id);
  await rawQuery(`INSERT INTO labels (name, description) VALUES ('internal', 'dbtest') ON CONFLICT DO NOTHING`);
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
  const { ensureEnforcement } = await import("../../src/db/enforcement.js");
  await ensureEnforcement();

  admin = await signIn("graphs-admin", FIRST_ADMINISTRATOR);
  alice = await signIn("alice");
  bob = await signIn("bob");
  // Members of the deployment, with nothing that reads past the base label.
  for (const person of [alice, bob]) {
    const res = await as(admin, { method: "POST", url: "/permissions/grants", payload: { permission: "direct", account_id: person.id } });
    expect(res.statusCode, res.body).toBe(201);
  }
});

afterAll(async () => {
  await app?.close();
  await system(async () => {
    const labels = (await rawQuery<{ name: string }>(`SELECT name FROM labels WHERE graph_id IS NOT NULL`)).map((l) => l.name);
    await rawQuery(`DELETE FROM claims WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM administrative_events`);
    // The policies this deployment's boundaries start with are written when a
    // release is first asked for; a later file in this database counts its own.
    await rawQuery(`DELETE FROM redaction_policies`);
    // A graph's gate, once set, keeps its setting at the graph's label.
    await rawQuery(`DELETE FROM gate_settings WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM gates WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM permission_grants`);
    await rawQuery(`DELETE FROM provider_clearances WHERE label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM label_reads WHERE label = ANY($1::text[]) OR reads = ANY($1::text[])`, [labels]);
    await rawQuery(`UPDATE private_graphs SET base_label = NULL`);
    await rawQuery(`DELETE FROM labels WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM parties WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM private_graphs`);
    await rawQuery(`DELETE FROM organization_members WHERE organization_id = ANY($1::uuid[])`, [made.organizations]);
    await rawQuery(`DELETE FROM parties WHERE NOT (id = ANY($1::uuid[]))`, [partiesBefore]);
  });
});

describe("a person's private graph", () => {
  it("is made once, from a signed-in session, with a base label only its owner reads", async () => {
    aliceGraph = await makeGraph(alice);
    bobGraph = await makeGraph(bob);
    made.graphs.push(aliceGraph.id, bobGraph.id);
    expect(aliceGraph.you_administer).toBe(true);
    expect(aliceGraph.labels).toHaveLength(1);
    expect(aliceGraph.labels[0]).toMatchObject({ name: aliceGraph.base_label, local_name: "base", is_base: true });
    // The name rows carry is the graph's key and a number.
    expect(aliceGraph.base_label).toMatch(/^g[0-9a-f]{10}-0$/);
    expect(aliceGraph.base_label).not.toBe(bobGraph.base_label);

    const again = await as(alice, { method: "POST", url: "/private-graphs", payload: {} });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("GRAPH_EXISTS");

    // A key is not a session: it cannot make a graph or change one.
    const key = await createApiKey({ userId: alice.id, name: "dbtest alice's script" });
    const byKey = await app.inject({
      method: "POST",
      url: `/private-graphs/${aliceGraph.id}/labels`,
      headers: { "x-api-key": key.plaintext },
      payload: { name: "by-key", description: "never made" },
    });
    expect(byKey.statusCode).toBe(403);

    expect((await resolveStanding(alice.id)).clearance).toContain(aliceGraph.base_label);
    for (const other of [bob, admin]) {
      const standing = await resolveStanding(other.id);
      expect(standing.clearance).not.toContain(aliceGraph.base_label);
      expect(standing.rawSourceLabels).not.toContain(aliceGraph.base_label);
    }
    // Having a graph makes nobody a member of the deployment.
    const stranger = await signIn("stranger");
    const strangers = await makeGraphAsNonMember(stranger);
    expect(strangers).toBe(403);
  });

  async function makeGraphAsNonMember(person: Person): Promise<number> {
    return (await as(person, { method: "POST", url: "/private-graphs", payload: {} })).statusCode;
  }

  it("holds what its owner reads and no one else is served", async () => {
    aliceClaim = await claimAt(aliceGraph.base_label, `Alice holds that ${SECRET}.`);
    const mine = await as(alice, { url: `/claims/${aliceClaim}` });
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.body).toContain(SECRET);
    for (const other of [bob, admin]) {
      expect((await as(other, { url: `/claims/${aliceClaim}` })).statusCode).toBe(404);
    }
  });

  it("gets further labels from its owner, and reading at one is the owner's to grant and to take back", async () => {
    const defined = await as(alice, {
      method: "POST",
      url: `/private-graphs/${aliceGraph.id}/labels`,
      payload: { name: LOCAL_NAME, description: "What the ledger group reads." },
    });
    expect(defined.statusCode, defined.body).toBe(201);
    zebra = defined.json().label.name;
    expect(zebra).toMatch(/^g[0-9a-f]{10}-[0-9a-f]{8}$/);
    expect(zebra).not.toContain("zebra");
    zebraClaim = await claimAt(zebra, `The ledger group holds that ${BOARD_SECRET}.`);

    // The base label reads no other label of the graph.
    const widen = await as(alice, { method: "POST", url: `/private-graphs/${aliceGraph.id}/labels/base/reads`, payload: { reads: LOCAL_NAME } });
    expect(widen.statusCode).toBe(422);
    expect(widen.json().code).toBe("BASE_READS_NOTHING");
    // A label of the graph may read another, named either way.
    const pair = await as(alice, { method: "POST", url: `/private-graphs/${aliceGraph.id}/labels/${LOCAL_NAME}/reads`, payload: { reads: "base" } });
    expect(pair.statusCode, pair.body).toBe(201);
    const unpair = await as(alice, { method: "DELETE", url: `/private-graphs/${aliceGraph.id}/labels/${zebra}/reads/${aliceGraph.base_label}` });
    expect(unpair.statusCode, unpair.body).toBe(204);
    // Not a label of another graph, and not one of the deployment's.
    for (const reads of [bobGraph.base_label, "internal"]) {
      const cross = await as(alice, { method: "POST", url: `/private-graphs/${aliceGraph.id}/labels/${LOCAL_NAME}/reads`, payload: { reads } });
      expect(cross.statusCode).toBe(422);
      expect(cross.json().code).toBe("UNKNOWN_LABEL");
    }

    // Bob is no one in Alice's graph.
    for (const request of [
      { url: `/private-graphs/${aliceGraph.id}` },
      { url: `/private-graphs/${aliceGraph.id}/grants` },
      { url: `/private-graphs/${aliceGraph.id}/log` },
      { method: "POST", url: `/private-graphs/${aliceGraph.id}/labels`, payload: { name: "bobs", description: "never made" } },
      { method: "POST", url: `/private-graphs/${aliceGraph.id}/grants`, payload: { permission: "read", account_id: bob.id, label: LOCAL_NAME } },
    ]) {
      for (const other of [bob, admin]) expect((await as(other, request)).statusCode, request.url).toBe(404);
    }

    const granted = await as(alice, {
      method: "POST",
      url: `/private-graphs/${aliceGraph.id}/grants`,
      payload: { permission: "read", account_id: bob.id, label: LOCAL_NAME },
    });
    expect(granted.statusCode, granted.body).toBe(201);
    expect(granted.json().grant).toMatchObject({ permission: "read", label: zebra, granted_via: "graph_administrator" });
    expect((await as(bob, { url: `/claims/${zebraClaim}` })).statusCode).toBe(200);
    // The grant is at one label: the rest of the graph stays closed.
    expect((await as(bob, { url: `/claims/${aliceClaim}` })).statusCode).toBe(404);
    expect((await as(admin, { url: `/claims/${zebraClaim}` })).statusCode).toBe(404);

    const listed = await as(alice, { url: `/private-graphs/${aliceGraph.id}/grants` });
    expect(listed.json().grants.map((g: { id: string }) => g.id)).toEqual([granted.json().grant.id]);
    // The deployment's administrator cannot remove it, and does not see it.
    const adminRemoves = await as(admin, { method: "DELETE", url: `/permissions/grants/${granted.json().grant.id}` });
    expect(adminRemoves.statusCode).toBe(404);

    const removed = await as(alice, { method: "DELETE", url: `/private-graphs/${aliceGraph.id}/grants/${granted.json().grant.id}` });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await as(bob, { url: `/claims/${zebraClaim}` })).statusCode).toBe(404);

    const log = await as(alice, { url: `/private-graphs/${aliceGraph.id}/log` });
    expect(log.json().entries.map((e: { event: string }) => e.event)).toEqual(
      expect.arrayContaining(["graph_made", "label_defined", "label_read_added", "label_read_removed", "granted", "removed"])
    );
  });
});

describe("everyone else", () => {
  it("is served no word of the graph by any GET route, as the second owner or as the administrator", async () => {
    // Not the ids: a route may say back the id it was asked with.
    const forbidden = [SECRET, BOARD_SECRET, aliceGraph.base_label, zebra, LOCAL_NAME];
    const ids = [aliceClaim, zebraClaim, aliceGraph.id];
    let asked = 0;
    for (const route of app.routeCatalog) {
      if (route.method !== "GET" || route.url.startsWith("/mcp") || route.url.includes("*")) continue;
      for (const id of route.url.includes(":") ? ids : [ids[0]!]) {
        const url = route.url.replace(/:[A-Za-z_]+/g, id);
        for (const reader of [bob, admin]) {
          const res = await as(reader, { url });
          asked++;
          for (const word of forbidden) {
            expect(res.body.includes(word), `${reader === bob ? "the second owner" : "the administrator"} GET ${url} answered with "${word}"`).toBe(false);
          }
        }
      }
    }
    expect(asked).toBeGreaterThan(400);
  }, 180_000);

  it("administers the deployment's labels and none of a graph's", async () => {
    const post = (url: string, payload: unknown, method = "POST") => as(admin, { method, url, payload });
    const labels = (await as(admin, { url: "/labels" })).json().labels.map((l: { name: string }) => l.name);
    expect(labels).toContain("internal");
    expect(labels.some((name: string) => /^g[0-9a-f]{10}-/.test(name))).toBe(false);

    const grant = await post("/permissions/grants", { permission: "read", account_id: admin.id, label: aliceGraph.base_label });
    expect([grant.statusCode, grant.json().code]).toEqual([404, "UNKNOWN_LABEL"]);
    const pair = await post("/labels/internal/reads", { reads: aliceGraph.base_label });
    expect([pair.statusCode, pair.json().code]).toEqual([404, "UNKNOWN_LABEL"]);
    const reverse = await post(`/labels/${zebra}/reads`, { reads: "internal" });
    expect([reverse.statusCode, reverse.json().code]).toEqual([404, "UNKNOWN_LABEL"]);
    const define = await post("/labels", { name: `reads-a-graph-${Date.now()}`, description: "never made", reads: [aliceGraph.base_label] });
    expect([define.statusCode, define.json().code]).toEqual([404, "UNKNOWN_LABEL"]);
    const providers = await post(`/labels/${aliceGraph.base_label}/providers`, { providers: [] }, "PUT");
    expect(providers.json().code).toBe("UNKNOWN_LABEL");
    const policy = await post("/redaction-policies", { from_label: aliceGraph.base_label, to_label: "internal", categories: [] }, "PUT");
    expect(policy.statusCode).toBeGreaterThanOrEqual(400);

    expect((await as(admin, { url: "/permissions/grants" })).body).not.toContain(aliceGraph.base_label);
    const log = (await as(admin, { url: "/permissions/log?limit=500" })).body;
    expect(log).not.toContain(aliceGraph.base_label);
    expect(log).not.toContain("graph_made");
    // The gates page makes every boundary the deployment's labels call for, and none with the label of a graph
    // that is not the asker's to administer. The graph's one boundary, to the public graph, was made with it.
    expect((await as(admin, { url: "/gates" })).statusCode).toBe(200);
    const boundaries = await system(() =>
      rawQuery<{ n: number }>(
        `SELECT count(*)::int AS n FROM redaction_policies p
          WHERE (p.from_label IN (SELECT name FROM labels WHERE graph_id = $1) AND p.to_label <> 'public')
             OR p.to_label IN (SELECT name FROM labels WHERE graph_id = $1)`,
        [aliceGraph.id]
      )
    );
    expect(boundaries[0]!.n).toBe(0);
  });

  it("is refused a release from a graph's label, its owner included", async () => {
    const res = await as(alice, {
      method: "POST",
      url: "/releases",
      payload: { node_id: aliceClaim, page_label: aliceGraph.base_label, to_label: "internal", form: "standing", scope: "node" },
    });
    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().code).toBe("PRIVATE_GRAPH_LABEL");
  });
});

describe("an organization's graph", () => {
  it("is its admins' to administer and its members' to read at the base label", async () => {
    const [org] = await rawQuery<{ id: string }>(
      `INSERT INTO contributors (display_name, kind) VALUES ($1, 'organization') RETURNING id`,
      [`dbtest org ${randomUUID()}`]
    );
    made.organizations.push(org!.id);
    const orgAdmin = alice;
    const member = bob;
    await rawQuery(
      `INSERT INTO organization_members (organization_id, account_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [org!.id, orgAdmin.id, member.id]
    );

    // A member is not an admin, and an outsider is no one.
    expect((await as(member, { method: "POST", url: "/private-graphs", payload: { owner_id: org!.id } })).statusCode).toBe(403);
    expect((await as(admin, { method: "POST", url: "/private-graphs", payload: { owner_id: org!.id } })).statusCode).toBe(403);
    const graph = await makeGraph(orgAdmin, org!.id);
    made.graphs.push(graph.id);
    expect(graph.you_administer).toBe(true);

    const claim = await claimAt(graph.base_label, "What the organization holds.");
    for (const reader of [orgAdmin, member]) expect((await as(reader, { url: `/claims/${claim}` })).statusCode).toBe(200);
    expect((await as(admin, { url: `/claims/${claim}` })).statusCode).toBe(404);

    const asMember = (await as(member, { url: `/private-graphs/${graph.id}` })).json().graph as Graph;
    expect(asMember.you_administer).toBe(false);
    const defines = await as(member, { method: "POST", url: `/private-graphs/${graph.id}/labels`, payload: { name: "mine", description: "never made" } });
    expect([defines.statusCode, defines.json().code]).toEqual([403, "NOT_YOURS"]);

    // A further label is read by those its admins grant: not by every member, and not by the admin who defined it until granted.
    const board = await as(orgAdmin, { method: "POST", url: `/private-graphs/${graph.id}/labels`, payload: { name: "board", description: "The board's." } });
    expect(board.statusCode, board.body).toBe(201);
    const boardClaim = await claimAt(board.json().label.name, "What the board holds.");
    for (const reader of [orgAdmin, member]) expect((await as(reader, { url: `/claims/${boardClaim}` })).statusCode).toBe(404);
    // A member is shown the labels of the graph they read, and no others.
    const seen = (await as(member, { url: `/private-graphs/${graph.id}` })).json().graph as Graph;
    expect(seen.labels.map((l) => l.local_name)).toEqual(["base"]);

    // The organization's own account reads none of it and administers nothing: a request made as the
    // organization carries that account's id, and reads what the person making it reads.
    const { graphsOf, labelsReadWithoutAGrant } = await import("../../src/services/private-graph-service.js");
    expect(await labelsReadWithoutAGrant(org!.id)).toEqual([]);
    expect(await graphsOf(org!.id)).toEqual([]);

    await rawQuery(`UPDATE organization_members SET removed_at = now() WHERE organization_id = $1 AND account_id = $2`, [org!.id, member.id]);
    expect((await as(member, { url: `/claims/${claim}` })).statusCode).toBe(404);
    expect((await as(member, { url: `/private-graphs/${graph.id}` })).statusCode).toBe(404);
  });
});

describe("the database", () => {
  it("refuses, on the owner's connection too, a pair between two graphs and a boundary with a graph's label", async () => {
    const refused = async (sql: string, params: unknown[]) => {
      try {
        await system(() => rawQuery(sql, params));
        return null;
      } catch (err) {
        return pgCode(err);
      }
    };
    const pair = `INSERT INTO label_reads (label, reads) VALUES ($1, $2)`;
    expect(await refused(pair, [zebra, bobGraph.base_label])).toBe("MVL21");
    expect(await refused(pair, ["internal", aliceGraph.base_label])).toBe("MVL21");
    expect(await refused(pair, [zebra, "internal"])).toBe("MVL21");
    expect(await refused(pair, [aliceGraph.base_label, zebra])).toBe("MVL21");
    expect(await refused(`INSERT INTO labels (name, description, graph_id, local_name) VALUES ($1, 'x', $2, 'elsewhere')`, ["gffffffffff-1", aliceGraph.id])).toBe("MVL20");
    expect(await refused(`UPDATE labels SET graph_id = $2 WHERE name = $1`, [zebra, bobGraph.id])).toBe("MVL20");

    const policy = (from: string, to: string | null) =>
      refused(
        `INSERT INTO redaction_policies (boundary_id, side, version, categories, body, hash, from_label, to_label, to_outside, sensitivity_label)
         VALUES (gen_random_uuid(), 'page', 1, '[]'::jsonb, 'x', 'x', $1, $2::text, $2::text IS NULL, $1)`,
        [from, to]
      );
    expect(await policy(aliceGraph.base_label, null)).toBe("MVL22");
    expect(await policy(aliceGraph.base_label, bobGraph.base_label)).toBe("MVL22");
    expect(await policy("internal", aliceGraph.base_label)).toBe("MVL22");
  });
});

describe("a graph's gate, beside the deployment's own", () => {
  it("is its administrators' to set and to read, and no part of it is the deployment's administrators'", async () => {
    // Alice sets her gate, which makes its boundary, its policy and the party that stands for the graph.
    const set = await as(alice, { method: "PUT", url: `/private-graphs/${aliceGraph.id}/gate`, payload: { acts_in_public: true, mode: "person" } });
    expect(set.statusCode, set.body).toBe(200);
    const [boundary] = await system(() =>
      rawQuery<{ boundary_id: string }>(`SELECT DISTINCT boundary_id FROM redaction_policies WHERE from_label = $1`, [aliceGraph.base_label])
    );
    const [party] = await system(() => rawQuery<{ id: string; name: string }>(`SELECT id, name FROM parties WHERE graph_id = $1`, [aliceGraph.id]));
    expect(boundary?.boundary_id).toBeTruthy();
    expect(party?.id).toBeTruthy();

    {
      // The deployment's administrator is not shown the gate, its label, its counts or its party.
      const gates = await as(admin, { url: "/gates" });
      expect(gates.statusCode).toBe(200);
      expect(gates.body).not.toContain(boundary!.boundary_id);
      expect(gates.body).not.toContain(aliceGraph.base_label);
      const backlog = await as(admin, { url: "/gate/backlog" });
      expect(backlog.body).not.toContain(boundary!.boundary_id);
      expect(backlog.body).not.toContain(aliceGraph.base_label);
      const parties = await as(admin, { url: "/parties" });
      expect(parties.statusCode).toBe(200);
      expect(parties.body).not.toContain(party!.id);
      expect(parties.body).not.toContain(party!.name);

      // Nor may they set it, or give anyone the permission to consent for the graph.
      const mode = await as(admin, { method: "PUT", url: `/gates/${boundary!.boundary_id}/settings`, payload: { mode: "open" } });
      expect([mode.statusCode, mode.json().code], mode.body).toEqual([403, "NOT_YOURS_TO_SET"]);
      const whole = await as(admin, { method: "PUT", url: `/gates/${boundary!.boundary_id}`, payload: { backlog_visible: false } });
      expect([whole.statusCode, whole.json().code], whole.body).toEqual([403, "NOT_YOURS_TO_SET"]);
      const consent = await as(admin, { method: "POST", url: "/permissions/grants", payload: { permission: "consent", account_id: bob.id, party_id: party!.id } });
      expect(consent.json().code, consent.body).toBe("UNKNOWN_PARTY");
      const [setting] = await system(() => rawQuery<{ id: string }>(`SELECT id FROM gate_settings WHERE boundary_id = $1 AND ended_at IS NULL`, [boundary!.boundary_id]));
      const end = await as(admin, { method: "DELETE", url: `/gates/settings/${setting!.id}` });
      expect(end.json().code, end.body).toBe("SETTING_NOT_FOUND");

      // Its owner, who reads its label, is shown it among the gates, as theirs to set.
      const own = await as(alice, { url: "/gates" });
      const mine = (own.json().gates as Array<Record<string, any>>).find((g) => g.gate_id === boundary!.boundary_id);
      expect(mine?.from).toBe(aliceGraph.base_label);
      expect(mine?.you_may_set.the_gate_as_a_whole).toBe(true);
      expect(mine).toMatchObject({ from_in_words: "your graph", to_in_words: expect.any(String) });
      // The graph's party stands at the graph's gate and at no other: a deployment's own gate does not offer it to set for.
      const others = (own.json().gates as Array<Record<string, any>>).filter((g) => !g.graph_id);
      for (const g of others) expect(JSON.stringify(g.you_may_set.for_parties)).not.toContain(party!.id);
      // What the site reads to show Review to a graph's administrator who holds no grant.
      expect((await as(alice, { url: "/permissions/mine" })).json().graphs_administered).toBeGreaterThanOrEqual(1);
      expect((await as(admin, { url: "/permissions/mine" })).json().graphs_administered).toBe(0);
      // Another graph's owner is not.
      expect((await as(bob, { url: "/gates" })).body).not.toContain(boundary!.boundary_id);

      // The owner holds no grant here, and sets and saves at the gate through its own routes all the same.
      const person = await as(alice, { method: "PUT", url: `/gates/${boundary!.boundary_id}/settings`, payload: { kind: "proposal", mode: "person" } });
      expect(person.statusCode, person.body).toBe(200);
      expect((await as(alice, { url: "/gate/queue" })).statusCode).toBe(200);
      const saved = await as(alice, {
        method: "PUT",
        url: "/redaction-policies",
        payload: { from_label: aliceGraph.base_label, to_label: mine!.to, categories: [{ name: "Clients", covers: "The name of a client." }] },
      });
      expect(saved.statusCode, saved.body).toBe(201);
      expect(((await as(alice, { url: "/redaction-policies" })).json().policies as Array<Record<string, any>>).some((p) => p.boundary_id === boundary!.boundary_id)).toBe(true);

      // The graph's policy leads to a label every member reads, and is listed to none of them: not by boundary, not by id.
      for (const other of [admin, bob]) {
        expect((await as(other, { url: "/redaction-policies?all=true" })).body).not.toContain(boundary!.boundary_id);
        expect((await as(other, { url: `/redaction-policies?boundary_id=${boundary!.boundary_id}` })).json().policies).toEqual([]);
        expect((await as(other, { url: `/redaction-policies/${saved.json().policy_id}` })).statusCode).toBe(404);
      }
      // The deployment's administrator may not save it either, and is told what anyone is told of a label that is not there.
      const theirs = await as(admin, { method: "PUT", url: "/redaction-policies", payload: { from_label: aliceGraph.base_label, to_label: mine!.to, categories: [] } });
      expect([theirs.statusCode, theirs.json().code], theirs.body).toEqual([404, "UNKNOWN_LABEL"]);
      // A policy toward anywhere but where the graph's gate leads is refused.
      const elsewhere = await as(alice, { method: "PUT", url: "/redaction-policies", payload: { from_label: aliceGraph.base_label, outside: true, categories: [] } });
      expect([elsewhere.statusCode, elsewhere.json().code], elsewhere.body).toEqual([400, "NOT_A_DESTINATION"]);
    }
  });
});
