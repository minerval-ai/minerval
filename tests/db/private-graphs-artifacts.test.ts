/**
 * An artifact in a private graph on an open graph (constitution §II.6,
 * §VIII.2; docs/private-graphs.md, "Artifacts in a graph"), against the real
 * app started with PRIVATE_GRAPHS on, the real tables and the database's own
 * enforcement. The Matcher is the only thing faked.
 *
 *  - A signed-in person proposes an artifact at a label of their graph, with
 *    material for its Steward. The proposal is read by them alone.
 *  - Accepted, the artifact is minted at that label: the node, its
 *    specification and the material sent to its Steward are all in the
 *    graph, and nobody else reads any of them.
 *  - The same proposal with no label named is on the public graph.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "private-graphs-artifacts-web-tier-key";

vi.hoisted(() => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_open_artifacts`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  process.env.PRIVATE_GRAPHS = "on";
  process.env.API_KEYS = "private-graphs-artifacts-web-tier-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROVIDER_LABELS;
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

vi.mock("../../src/llm/agents/matcher.js", () => ({
  matchClaim: vi.fn(async () => ({
    outcome: "new",
    is_match: false,
    matched_claim_id: null,
    new_canonical_form: null,
    kind: null,
    instance_stance: "affirms",
    alternative_matches: [],
    curator_review: null,
  })),
}));
vi.mock("../../src/llm/agents/domain-prior.js", () => ({ inferDomainPrior: vi.fn(async () => []) }));
vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embeddings in tests");
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { runAtLabel } from "../../src/llm/usage-context.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import { applyAcceptanceEffects } from "../../src/services/contribution-acceptance.js";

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

/** What review's acceptance does, done at the proposal's own label as the Reviewer's run is. */
async function accept(contributionId: string, label: string): Promise<string> {
  return system(async () => {
    const effects = await runAtLabel(label, "a reviewer's run", () => applyAcceptanceEffects(contributionId, {}));
    expect(effects.ok).toBe(true);
    await rawQuery(`UPDATE contributions SET review_status = 'accepted' WHERE id = $1`, [contributionId]);
    const [row] = await rawQuery<{ claim_id: string }>(`SELECT claim_id FROM contributions WHERE id = $1`, [contributionId]);
    return row!.claim_id;
  });
}

const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T | undefined> =>
  (await system(() => rawQuery<T>(sql, params)))[0];

let alice: Person;
let bob: Person;
let base: string;

beforeAll(async () => {
  setNoContextSessionForTests(null);
  resetProviderClearanceForTests();
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
  alice = await signIn("artifacts-alice");
  bob = await signIn("artifacts-bob");
  const made = await as(alice, { method: "POST", url: "/private-graphs", payload: {} });
  expect(made.statusCode, made.body).toBe(201);
  base = made.json().graph.base_label;
});

afterAll(async () => {
  await app?.close();
  await system(async () => {
    const labels = (await rawQuery<{ name: string }>(`SELECT name FROM labels WHERE graph_id IS NOT NULL`)).map((l) => l.name);
    for (const table of ["jobs", "node_messages", "artifact_documents", "artifact_specs", "contributions", "claims"]) {
      await rawQuery(`DELETE FROM ${table} WHERE sensitivity_label = ANY($1::text[])`, [labels]).catch(() => undefined);
    }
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

describe("an artifact proposed at a label of your graph", () => {
  const title = `How our renewals pipeline loses accounts ${randomUUID()}`;
  const material = "Accounts lapse where the renewal notice goes to a mailbox nobody reads.";
  let contribution: string;
  let node: string;

  it("is a proposal in the graph, read by its person alone", async () => {
    const res = await as(alice, {
      method: "POST",
      url: "/claims/propose-artifact",
      payload: { subtype: "other", specification: title, material, assess: false, label: base },
    });
    expect(res.statusCode, res.body).toBe(202);
    contribution = res.json().contribution.id;
    expect(await one(`SELECT sensitivity_label FROM contributions WHERE id = $1`, [contribution])).toEqual({ sensitivity_label: base });
    expect((await as(alice, { url: `/contributions/${contribution}` })).statusCode).toBe(200);
    expect((await as(bob, { url: `/contributions/${contribution}` })).statusCode).toBe(404);
    expect((await app.inject({ url: `/contributions/${contribution}` })).statusCode).toBe(404);
  });

  it("is minted in the graph when review accepts it, with its material sent to its Steward there", async () => {
    node = await accept(contribution, base);
    expect(await one(`SELECT kind, text, sensitivity_label FROM claims WHERE id = $1`, [node])).toEqual({
      kind: "artifact",
      text: title,
      sensitivity_label: base,
    });
    expect(await one(`SELECT subtype, sensitivity_label FROM artifact_specs WHERE claim_id = $1`, [node])).toEqual({
      subtype: "other",
      sensitivity_label: base,
    });
    const message = await one<{ body: string; sensitivity_label: string }>(
      `SELECT body, sensitivity_label FROM node_messages WHERE node_id = $1 AND body LIKE '%' || $2 || '%'`,
      [node, material]
    );
    expect(message?.sensitivity_label).toBe(base);
    expect(message?.body).toContain(material);
  });

  it("is read by its person and by nobody else", async () => {
    const hers = await as(alice, { url: `/claims/${node}` });
    expect(hers.statusCode, hers.body).toBe(200);
    expect(hers.json()).toMatchObject({ claim: { kind: "artifact", label: base } });
    expect((await as(bob, { url: `/claims/${node}` })).statusCode).toBe(404);
    expect((await app.inject({ url: `/claims/${node}` })).statusCode).toBe(404);
  });

  it("is on the public graph where no label is named", async () => {
    const res = await as(alice, {
      method: "POST",
      url: "/claims/propose-artifact",
      payload: { subtype: "other", specification: `A primer on rent control ${randomUUID()}`, assess: false },
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(await one(`SELECT sensitivity_label FROM contributions WHERE id = $1`, [res.json().contribution.id])).toEqual({
      sensitivity_label: "public",
    });
  });
});
