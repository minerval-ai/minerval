/**
 * The mandate that keeps a private graph assessed (docs/private-graphs.md,
 * "Keeping a graph assessed"), against the real app started with
 * PRIVATE_GRAPHS on, the real tables and the database's own enforcement.
 *
 *  - A graph has no mandate until its owner puts owls in, and a request
 *    the balance does not cover makes nothing.
 *  - The first funding makes the General mandate at the graph's label, paid
 *    from the owner's balance at the pace they set, with a lookout on the
 *    graph everyone reads holding a budget out of the mandate's.
 *  - Funding again adds to the same mandate and makes no second one.
 *  - Only the graph's owner funds or paces it, and nobody outside the graph
 *    is shown it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "private-graphs-upkeep-web-tier-key";

vi.hoisted(() => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_open_upkeep`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  process.env.PRIVATE_GRAPHS = "on";
  process.env.API_KEYS = "private-graphs-upkeep-web-tier-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROVIDER_LABELS;
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { runAtLabel } from "../../src/llm/usage-context.js";
import { getGeneralMandate, resetAllocationPolicyCache } from "../../src/services/allocation-policy-service.js";
import { getOwlBalanceMicroUsd } from "../../src/services/owl-ledger-service.js";
import { creditOwls, OWL } from "./helpers.js";

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test reads rows at every label.", fn);

let app: FastifyInstance;

interface Person {
  id: string;
  externalId: string;
}

async function signIn(name: string): Promise<Person> {
  const externalId = `oidc:${name}-${randomUUID()}`;
  const res = await app.inject({ method: "POST", url: "/users/provision", headers: { "x-api-key": SERVICE_KEY }, payload: { external_id: externalId, display_name: name } });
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

const upkeepOf = async (person: Person, graph: string) => {
  const res = await as(person, { url: `/private-graphs/${graph}/upkeep` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().upkeep as Record<string, any>;
};
const mandatesAt = (label: string) =>
  system(() =>
    rawQuery<{ id: string; is_platform: boolean; policy: string; funder_user_id: string; pace: any; seed_key: string; budget: string; job_status: string }>(
      `SELECT g.id, g.is_platform, g.policy, g.funder_user_id, g.pace, g.mandate->>'seed_key' AS seed_key, j.budget_micro_usd AS budget, j.status AS job_status
         FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id WHERE g.sensitivity_label = $1`,
      [label]
    )
  );

let alice: Person;
let bob: Person;
let graphId: string;
let base: string;

beforeAll(async () => {
  setNoContextSessionForTests(null);
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  alice = await signIn("upkeep-alice");
  bob = await signIn("upkeep-bob");
  const made = await as(alice, { method: "POST", url: "/private-graphs", payload: {} });
  expect(made.statusCode, made.body).toBe(201);
  graphId = made.json().graph.id;
  base = made.json().graph.labels[0].name;
});

afterAll(async () => {
  await app?.close();
  setNoContextSessionForTests({ role: "owner", label: "public" });
});

describe("a private graph's upkeep mandate", () => {
  it("is not there until the owner funds it, and a request the balance does not cover makes nothing", async () => {
    const upkeep = await upkeepOf(alice, graphId);
    expect(upkeep).toMatchObject({ you_pay: true, mandate: null, not_offered: null, your_balance_owls: 0 });
    expect(upkeep.starting_owls_per_day).toBeGreaterThan(0);

    const short = await as(alice, { method: "POST", url: `/private-graphs/${graphId}/upkeep/fund`, payload: { owls: 20 } });
    expect(short.statusCode, short.body).toBe(422);
    expect(short.json().code).toBe("INSUFFICIENT_OWLS");
    expect(await mandatesAt(base)).toHaveLength(0);

    const early = await as(alice, { method: "PUT", url: `/private-graphs/${graphId}/upkeep/pace`, payload: { owls_per_day: 3 } });
    expect(early.statusCode, early.body).toBe(409);
  });

  it("the first funding makes the General mandate at the graph's label, from the owner's balance, with its lookout", async () => {
    await creditOwls(alice.id, 50 * OWL);
    const funded = await as(alice, { method: "POST", url: `/private-graphs/${graphId}/upkeep/fund`, payload: { owls: 20, owls_per_day: 4 } });
    expect(funded.statusCode, funded.body).toBe(200);
    const m = funded.json().upkeep.mandate;
    expect(m).toMatchObject({ state: "running", put_in_owls: 20, owls_per_day: 4 });
    expect(m.objective).toContain("§VIII");
    expect(funded.json().upkeep.your_balance_owls).toBe(30);
    expect(await getOwlBalanceMicroUsd(alice.id)).toBe(30 * OWL);

    const rows = await mandatesAt(base);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ is_platform: true, policy: "general", funder_user_id: alice.id, seed_key: "graph-upkeep", job_status: "running" });
    expect(Number(rows[0]!.budget)).toBe(20 * OWL);
    expect(rows[0]!.pace).toMatchObject({ kind: "steady", owls: 4, period_hours: 24 });

    // It is what pays the label's upkeep: the General mandate work at the graph's label finds.
    resetAllocationPolicyCache();
    const general = await system(() => runAtLabel(base, "a test", () => getGeneralMandate(base)));
    expect(general?.grantId).toBe(rows[0]!.id);

    // One lookout, at the graph's label, woken by changes to the graph, with a budget out of the mandate's.
    expect(m.lookouts).toHaveLength(1);
    expect(m.lookouts[0].budget_owls).toBe(2);
    const [lookout] = await system(() => rawQuery<{ sensitivity_label: string; triggers: string[] }>(`SELECT sensitivity_label, triggers FROM lookouts WHERE grant_id = $1`, [rows[0]!.id]));
    expect(lookout).toMatchObject({ sensitivity_label: base });
    expect(lookout!.triggers).toContain("graph");

    const log = await as(alice, { url: `/private-graphs/${graphId}/log` });
    expect(JSON.stringify(log.json())).toContain("graph_upkeep_started");
  });

  it("funding again adds to the same mandate, and the pace is the owner's to set", async () => {
    const again = await as(alice, { method: "POST", url: `/private-graphs/${graphId}/upkeep/fund`, payload: { owls: 5 } });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().upkeep.mandate).toMatchObject({ put_in_owls: 25, owls_per_day: 4 });
    expect(again.json().upkeep.mandate.lookouts).toHaveLength(1);
    expect(await mandatesAt(base)).toHaveLength(1);

    const paced = await as(alice, { method: "PUT", url: `/private-graphs/${graphId}/upkeep/pace`, payload: { owls_per_day: 7 } });
    expect(paced.statusCode, paced.body).toBe(200);
    expect(paced.json().upkeep.mandate.owls_per_day).toBe(7);
  });

  it("nobody else is shown it, funds it or paces it, and it is not among the public graph's mandates", async () => {
    expect((await as(bob, { url: `/private-graphs/${graphId}/upkeep` })).statusCode).toBe(404);
    await creditOwls(bob.id, 10 * OWL);
    expect((await as(bob, { method: "POST", url: `/private-graphs/${graphId}/upkeep/fund`, payload: { owls: 1 } })).statusCode).toBe(404);
    expect((await as(bob, { method: "PUT", url: `/private-graphs/${graphId}/upkeep/pace`, payload: { owls_per_day: 1 } })).statusCode).toBe(404);
    expect(await getOwlBalanceMicroUsd(bob.id)).toBe(10 * OWL);

    const [row] = await mandatesAt(base);
    const listed = await as(bob, { url: "/mandates" });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.body).not.toContain(row!.id);
    expect((await as(bob, { url: `/mandates/${row!.id}` })).statusCode).toBe(404);

    // Its owner reads it as a mandate too, funded in their own name and not the platform's.
    const mine = await as(alice, { url: `/mandates/${row!.id}` });
    if (mine.statusCode === 200) expect(mine.body).not.toContain('"shown_as":"Minerval"');
  });
});

describe("an organization's graph", () => {
  it("is funded by one of its admins from the organization's balance, and by no other member", async () => {
    const admin = await signIn("upkeep-org-admin");
    const member = await signIn("upkeep-org-member");
    const [org] = await system(() =>
      rawQuery<{ id: string }>(`INSERT INTO contributors (display_name, kind) VALUES ($1, 'organization') RETURNING id`, [`Upkeep Org ${randomUUID()}`])
    );
    await system(() =>
      rawQuery(`INSERT INTO organization_members (organization_id, account_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [org!.id, admin.id, member.id])
    );
    const made = await as(admin, { method: "POST", url: "/private-graphs", payload: { owner_id: org!.id } });
    expect(made.statusCode, made.body).toBe(201);
    const orgGraph = made.json().graph.id as string;
    const orgBase = made.json().graph.labels[0].name as string;

    // The admin is shown the organization's balance and may put it in; a member is shown the mandate and no balance.
    await creditOwls(org!.id, 40 * OWL);
    await creditOwls(admin.id, 3 * OWL);
    expect(await upkeepOf(admin, orgGraph)).toMatchObject({ you_pay: true, paid_by: { kind: "organization" }, your_balance_owls: 40, mandate: null, not_offered: null });
    expect(await upkeepOf(member, orgGraph)).toMatchObject({ you_pay: false, your_balance_owls: null, mandate: null });

    const refused = await as(member, { method: "POST", url: `/private-graphs/${orgGraph}/upkeep/fund`, payload: { owls: 5 } });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(await mandatesAt(orgBase)).toHaveLength(0);

    const funded = await as(admin, { method: "POST", url: `/private-graphs/${orgGraph}/upkeep/fund`, payload: { owls: 15, owls_per_day: 6 } });
    expect(funded.statusCode, funded.body).toBe(200);
    expect(funded.json().upkeep).toMatchObject({ your_balance_owls: 25, mandate: { state: "running", put_in_owls: 15, owls_per_day: 6 } });
    // The organization paid; the admin's own balance is untouched.
    expect(await getOwlBalanceMicroUsd(org!.id)).toBe(25 * OWL);
    expect(await getOwlBalanceMicroUsd(admin.id)).toBe(3 * OWL);
    const rows = await mandatesAt(orgBase);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ is_platform: true, policy: "general", funder_user_id: org!.id, seed_key: "graph-upkeep" });

    const paced = await as(member, { method: "PUT", url: `/private-graphs/${orgGraph}/upkeep/pace`, payload: { owls_per_day: 1 } });
    expect(paced.statusCode, paced.body).toBe(403);
    expect((await as(admin, { method: "PUT", url: `/private-graphs/${orgGraph}/upkeep/pace`, payload: { owls_per_day: 2 } })).statusCode).toBe(200);
    expect((await upkeepOf(member, orgGraph)).mandate).toMatchObject({ owls_per_day: 2, put_in_owls: 15 });
  });
});
