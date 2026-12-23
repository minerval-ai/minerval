/**
 * A private graph paying for work on the public graph (constitution §VIII.5;
 * docs/private-graphs.md, "Paying for work on the public graph"), against
 * the real app and the database's own enforcement.
 *
 *  - Nothing is paid until the graph's owner has said that its mandates may.
 *  - A payment with no words of its own is placed at once: the pass is at
 *    `public`, tells its Steward nothing of who pays, and counts against the
 *    paying mandate here.
 *  - A brief, and a new mandate's terms, go through the graph's gate first.
 *    Through as written the payment is placed; with a passage removed or a
 *    part held it is not, and the mandate that pays is told.
 *  - Readers of the public graph are shown a private graph as the funder, by
 *    name only where its owner chose that, with the stake either way, and
 *    never the mandate's id or title.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const SERVICE_KEY = "private-graph-funding-web-tier-key";

vi.hoisted(() => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_open_funding`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  process.env.PRIVATE_GRAPHS = "on";
  process.env.API_KEYS = "private-graph-funding-web-tier-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROVIDER_LABELS;
  process.env.OFFICER_SITTINGS_ENABLED = "false";
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import { runAtLabel, withAgent, withPassBudget } from "../../src/llm/usage-context.js";
import { executeRedactorTool } from "../../src/llm/tools/redactor-tools.js";
import { fundPublicWorkForMandate, getFundPublicWorkToolDefinitions } from "../../src/llm/tools/fund-public-work.js";
import { executeSpendTool, getSpendToolDefinitions } from "../../src/llm/tools/spend-tools.js";
import { runBudgetLeft } from "../../src/llm/run-funding.js";
import { commissionNodePass } from "../../src/services/commission-service.js";
import { followGraphGates, graphGateNote } from "../../src/services/graph-gate-service.js";
import { FUNDED_BY_A_GRAPH_NO_BRIEF, fundPublicWork, petitionAPrivateGraph } from "../../src/services/public-funding-service.js";
import { getFundingLabelForJob } from "../../src/services/grant-service.js";
import { grantCommittedMicroUsd, regrantEdges } from "../../src/services/regrant-service.js";
import { GRAPH_GATE_CATEGORIES } from "../../src/services/redaction-policy.js";
import { creditOwls, OWL } from "./helpers.js";

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and reads rows at every label.", fn);
const one = async <T>(sql: string, params: unknown[]) => (await system(() => rawQuery<T>(sql, params)))[0]!;
const tag = randomUUID().slice(0, 8);

let app: FastifyInstance;
let owner: { id: string; externalId: string };
let graphId: string;
let label: string;
let mandate: string;
let mandateJob: string;

function as(person: { externalId: string }, request: { method?: string; url: string; payload?: unknown }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": person.externalId },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}
const set = async (payload: Record<string, unknown>) => {
  const res = await as(owner, { method: "PUT", url: `/private-graphs/${graphId}/gate`, payload });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().gate as Record<string, any>;
};
const publicNode = async (text: string) => (await one<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, 'public') RETURNING id`, [`${text} ${tag}.`])).id;
const pay = async (input: Record<string, unknown>) =>
  JSON.parse((await runAtLabel(label, "a sitting", () => withAgent("grantmaker", () => fundPublicWorkForMandate(mandate, "grantmaker", input)))).text) as Record<string, any>;
const redactor = async (item: string, name: string, input: Record<string, unknown> = {}) =>
  JSON.parse(await runAtLabel(label, "a redactor's run", () => withAgent("redactor", () => executeRedactorTool(name, input, { pageId: item })))) as Record<string, any>;
const funding = (id: string) => one<{ state: string; note: string | null; item_id: string | null; to_grant_id: string | null; sensitivity_label: string }>(`SELECT * FROM graph_fundings WHERE id = $1`, [id]);
const committed = () => system(() => grantCommittedMicroUsd({ id: mandate, budgetJobId: mandateJob }));
const passOn = (nodeId: string) =>
  one<{ n: number; grant_id: string | null; label: string | null }>(
    `SELECT count(*)::int AS n, min(al.grant_id::text) AS grant_id, min(al.sensitivity_label) AS label FROM action_allocations al
      WHERE al.exclusion_group = 'assess:' || $1::text AND al.released_at IS NULL`,
    [nodeId]
  );
const told = async () => (await system(() => rawQuery<{ summary: string }>(`SELECT summary FROM mandate_inbox WHERE grant_id = $1 ORDER BY created_at DESC, id`, [mandate]))).map((r) => r.summary);

beforeAll(async () => {
  setNoContextSessionForTests(null);
  resetProviderClearanceForTests();
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  const externalId = `oidc:funder-${randomUUID()}`;
  const made = await app.inject({ method: "POST", url: "/users/provision", headers: { "x-api-key": SERVICE_KEY }, payload: { external_id: externalId, display_name: `Hollis ${tag}` } });
  expect(made.statusCode, made.body).toBe(200);
  owner = { id: made.json().user.id, externalId };
  const graph = await as(owner, { method: "POST", url: "/private-graphs", payload: {} });
  expect(graph.statusCode, graph.body).toBe(201);
  graphId = graph.json().graph.id;
  label = graph.json().graph.labels[0].name;
  await creditOwls(owner.id, 200 * OWL);
  const funded = await as(owner, { method: "POST", url: `/private-graphs/${graphId}/upkeep/fund`, payload: { owls: 100, owls_per_day: 100 } });
  expect(funded.statusCode, funded.body).toBeLessThan(300);
  const g = await one<{ id: string; budget_job_id: string }>(`SELECT id, budget_job_id FROM grants WHERE sensitivity_label = $1`, [label]);
  mandate = g.id;
  mandateJob = g.budget_job_id;
}, 120_000);

afterAll(async () => {
  await app?.close();
  setNoContextSessionForTests({ role: "owner", label: "public" });
});

describe("whether a private graph's mandates may pay for public work", () => {
  it("is the owner's choice, off until it is made, and made with the owner's stake said", async () => {
    const node = await publicNode("A node nobody may pay for yet");
    expect(await pay({ node_id: node, owls: 2, reason: "It matters." })).toMatchObject({ success: false, code: "NOT_ALLOWED" });
    expect((await passOn(node)).n).toBe(0);
    expect(await graphGateNote(label)).toMatch(/has not allowed its mandates to pay/);

    const unsaid = await as(owner, { method: "PUT", url: `/private-graphs/${graphId}/gate`, payload: { funds_public_work: true } });
    expect(unsaid.json()).toMatchObject({ code: "STAKE_NEEDED" });
    expect(await set({ funds_public_work: true, funder_stake: "Sells monitoring software." })).toMatchObject({ funds_public_work: true, named_as_funder: false, funder_stake: "Sells monitoring software." });
    expect(await graphGateNote(label)).toMatch(/fund_public_work does it.*as a private graph, not by name/);
    const log = (await as(owner, { url: `/private-graphs/${graphId}/log` })).json().entries as any[];
    expect(JSON.stringify(log)).toContain("funds_public_work");
  });

  it("is a tool of every agent that pays for work, at the graph's labels and nowhere else", async () => {
    const names = (at: string) => runAtLabel(at, "a run", async () => getSpendToolDefinitions().map((t) => t.name));
    expect(await names(label)).toContain("fund_public_work");
    expect(await names("public")).not.toContain("fund_public_work");
    expect(await runAtLabel("public", "a run", async () => getFundPublicWorkToolDefinitions())).toEqual([]);
  });

  it("says no to a node of the graph's own, and to naming two things at once", async () => {
    const mine = (await one<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [`Ours ${tag}.`, label])).id;
    expect(await pay({ node_id: mine, owls: 2, reason: "x" })).toMatchObject({ code: "NOT_FOUND" });
    expect(await pay({ node_id: mine, mandate_id: mandate, owls: 2, reason: "x" })).toMatchObject({ success: false });
    expect(await pay({ mandate_id: mandate, owls: 2, reason: "x" })).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("a payment with no words of its own", () => {
  it("commissions the pass at public at once, tells its Steward nothing of the payer, and counts against the mandate", async () => {
    const node = await publicNode("Interpretability tools find most planted flaws");
    const before = await committed();
    const res = await pay({ node_id: node, owls: 3, reason: "Our clients ask about this." });
    expect(res).toMatchObject({ success: true, state: "placed" });
    expect(await passOn(node)).toEqual({ n: 1, grant_id: mandate, label: "public" });
    expect((await committed()) - before).toBe(3 * OWL);

    const messages = await system(() => rawQuery<Record<string, unknown>>(`SELECT * FROM node_messages WHERE node_id = $1`, [node]));
    expect(JSON.stringify(messages)).toContain(FUNDED_BY_A_GRAPH_NO_BRIEF);
    const there = JSON.stringify([messages, await system(() => rawQuery(`SELECT * FROM action_allocations WHERE exclusion_group = 'assess:' || $1::text`, [node]))]);
    expect(there).not.toContain("Our clients ask");
    expect(there).not.toContain(label);
    // The reason stays in the graph, where its people read it.
    const gate = (await as(owner, { url: `/private-graphs/${graphId}/gate` })).json().gate;
    expect(gate.public_fundings[0]).toMatchObject({ kind: "node", node_id: node, owls: 3, state: "placed", reason: "Our clients ask about this.", paid_by_mandate: mandate });

    // Paid for already, a second payment buys nothing and costs nothing.
    const again = await committed();
    expect(await pay({ node_id: node, owls: 3, reason: "x" })).toMatchObject({ success: false, code: "NOT_PLACED" });
    expect(await committed()).toBe(again);
  });

  it("is refused past what the mandate holds", async () => {
    const node = await publicNode("A node too dear");
    expect(await pay({ node_id: node, owls: 5000, reason: "x" })).toMatchObject({ success: false, code: "NOT_PLACED" });
    expect((await passOn(node)).n).toBe(0);
  });

  it("shows public readers a private graph as the funder, by name only where its owner chose that, and the stake either way", async () => {
    const shown = () => runAtLabel("public", "a reader", () => getFundingLabelForJob(mandateJob));
    expect(await shown()).toEqual({ type: "grant", label: "a mandate in a private graph", stake: "Sells monitoring software." });
    await set({ named_as_funder: true });
    expect(await shown()).toEqual({ type: "grant", label: `a mandate in the private graph of Hollis ${tag}`, stake: "Sells monitoring software." });
    await set({ named_as_funder: false, funder_stake: "" });
    expect(await shown()).toEqual({ type: "grant", label: "a mandate in a private graph" });
    await set({ funder_stake: "Sells monitoring software." });
  });
});

describe("words sent with a payment", () => {
  it("wait at the gate, with only the Redactor's run held for, and the pass is placed when the Redactor lets them through", async () => {
    const node = await publicNode("Red teaming finds jailbreaks that evaluations miss");
    const before = await committed();
    const res = await pay({ node_id: node, owls: 2, brief: "Does this hold for agents as well as for chat?", reason: "x" });
    expect(res).toMatchObject({ success: true, state: "waiting" });
    const atGate = await committed();
    expect(atGate - before).toBeLessThan(2 * OWL);
    expect((await passOn(node)).n).toBe(0);
    const item = (await funding(res.payment_id)).item_id!;
    const page = await redactor(item, "get_page_to_redact");
    expect(JSON.stringify(page)).toContain("Does this hold for agents");
    expect(JSON.stringify(page)).toContain("the brief of a pass a private graph pays for");
    expect((await redactor(item, "finish_redaction", { least_sure: [] })).success).toBe(true);

    expect(await funding(res.payment_id)).toMatchObject({ state: "placed", sensitivity_label: label });
    expect(await passOn(node)).toEqual({ n: 1, grant_id: mandate, label: "public" });
    expect((await committed()) - atGate).toBe(2 * OWL);
    expect(JSON.stringify(await system(() => rawQuery(`SELECT * FROM node_messages WHERE node_id = $1`, [node])))).toContain("Does this hold for agents");
    expect((await told())[0]).toMatch(/2 owls for a pass on a node on the public graph was placed/);
    // Looked at again, it is not placed twice.
    await followGraphGates();
    expect((await passOn(node)).n).toBe(1);
  });

  it("are not sent with a gap: a passage removed means the payment is not made, and the mandate is told", async () => {
    const node = await publicNode("Evaluations predict deployment behaviour");
    const res = await pay({ node_id: node, owls: 2, brief: "Our client Acme Hydro relies on this. Does it hold?", reason: "x" });
    const item = (await funding(res.payment_id)).item_id!;
    const page = await redactor(item, "get_page_to_redact");
    const category = GRAPH_GATE_CATEGORIES[1]!.name;
    expect((await redactor(item, "redact", { part: page.parts[0].part, passage: "Our client Acme Hydro", category, note: "A client." })).success).toBe(true);
    expect((await redactor(item, "finish_redaction", { least_sure: [] })).success).toBe(true);
    expect(await funding(res.payment_id)).toMatchObject({ state: "not_placed" });
    expect((await passOn(node)).n).toBe(0);
    expect((await told())[0]).toMatch(/was not placed.*passage of its words was removed/);
  });

  it("held, the mandate is told once and the payment is placed when an administrator lifts the hold", async () => {
    const node = await publicNode("Sandbagging is detectable");
    const res = await pay({ node_id: node, owls: 2, brief: "What would show it is not?", reason: "x" });
    const item = (await funding(res.payment_id)).item_id!;
    const page = await redactor(item, "get_page_to_redact");
    expect((await redactor(item, "hold_part", { part: page.parts[0].part, reason: "policy", note: "Unsure." })).success).toBe(true);
    expect((await redactor(item, "finish_redaction", { least_sure: [] })).success).toBe(true);
    await followGraphGates();
    expect(await funding(res.payment_id)).toMatchObject({ state: "held" });
    const heldSaid = (await told()).filter((s) => /is held at the gate/.test(s)).length;
    await followGraphGates();
    expect((await told()).filter((s) => /is held at the gate/.test(s))).toHaveLength(heldSaid);
    const lifted = await as(owner, { method: "POST", url: "/gate/decisions", payload: { items: [{ item_id: item, part: page.parts[0].part, decision: "lift" }, { item_id: item, part: null, decision: "consent" }, { item_id: item, part: page.parts[0].part, decision: "consent" }] } });
    expect(lifted.statusCode, lifted.body).toBe(200);
    await followGraphGates();
    expect(await funding(res.payment_id)).toMatchObject({ state: "placed" });
    expect((await passOn(node)).n).toBe(1);
  });

  it("of a new mandate become its terms, with a private graph shown as its funder", async () => {
    const res = await pay({ new_mandate: { title: `Claims about frontier models ${tag}`, objective: "Keep the claims labs make about their models assessed." }, owls: 10, reason: "Our site rests on them." });
    expect(res).toMatchObject({ success: true, state: "waiting" });
    const item = (await funding(res.payment_id)).item_id!;
    expect((await redactor(item, "finish_redaction", { least_sure: [] })).success).toBe(true);
    const row = await funding(res.payment_id);
    expect(row, row.note ?? "").toMatchObject({ state: "placed" });
    const g = await one<{ sensitivity_label: string; mandate: Record<string, unknown>; directed_in_public: boolean }>(`SELECT sensitivity_label, mandate, directed_in_public FROM grants WHERE id = $1`, [row.to_grant_id]);
    expect(g).toMatchObject({ sensitivity_label: "public", directed_in_public: true, mandate: { origin: "private_graph", funder_named: false, funder_stake: "Sells monitoring software." } });

    const page = await app.inject({ method: "GET", url: `/mandates/${row.to_grant_id}` });
    expect(page.statusCode, page.body).toBe(200);
    expect(page.body).toContain("a private graph");
    expect(page.body).toContain("Sells monitoring software.");
    for (const secret of [mandate, label, `Hollis ${tag}`, owner.id, "Our site rests"]) expect(page.body).not.toContain(secret);
    const edges = await runAtLabel("public", "a reader", () => regrantEdges(row.to_grant_id!));
    expect(edges.fundedBy).toEqual([{ grant_id: null, title: "a private graph", owls: 10, note: null, stake: "Sells monitoring software." }]);

    // More money behind it carries no words, and goes at once.
    expect(await pay({ mandate_id: row.to_grant_id, owls: 5, reason: "x" })).toMatchObject({ success: true, state: "placed" });
    expect((await runAtLabel("public", "a reader", () => regrantEdges(row.to_grant_id!))).fundedBy[0]).toMatchObject({ grant_id: null, owls: 15 });
  });

  it("from a run come out of its budget at once, and the mandate paying for the run pays when they are through", async () => {
    const own = (await one<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [`The graph's own node ${tag}.`, label])).id;
    const pass = await runAtLabel(label, "a commission", () => commissionNodePass({ payer: { kind: "grant", grantId: mandate }, claimId: own, budgetMicroUsd: 10 * OWL, brief: "Assess it.", commissionedBy: "grantmaker" }));
    if (!pass.ok) throw new Error(pass.message);
    const [bare, asked] = [await publicNode("A node a Steward's own rests on"), await publicNode("Another a Steward's own rests on")];
    const { said, asks, starts, left } = (
      await runAtLabel(label, "a Steward's run", () =>
        withAgent("steward", () =>
          withPassBudget({ microUsd: 10 * OWL, source: "a commission", funding: { actionId: pass.actionId } }, async () => ({
            said: JSON.parse((await executeSpendTool("fund_public_work", { node_id: bare, owls: 3, reason: "It carries this one." }))!),
            asks: JSON.parse((await executeSpendTool("fund_public_work", { node_id: asked, owls: 2, brief: "Is the sample large enough?", reason: "x" }))!),
            starts: JSON.parse((await executeSpendTool("fund_public_work", { new_mandate: { title: "t", objective: "o" }, owls: 1, reason: "x" }))!),
            left: runBudgetLeft(),
          }))
        )
      )
    ).value;
    expect(said, said.message).toMatchObject({ success: true, state: "placed" });
    expect(said.message).toContain("You have 7 owls left.");
    expect(asks, asks.message).toMatchObject({ success: true, state: "waiting" });
    expect(starts).toMatchObject({ success: false });
    expect(left).toBe(5 * OWL);
    expect(await passOn(bare)).toEqual({ n: 1, grant_id: mandate, label: "public" });
    expect((await redactor((await funding(asks.payment_id)).item_id!, "finish_redaction", { least_sure: [] })).success).toBe(true);
    expect(await passOn(asked)).toEqual({ n: 1, grant_id: mandate, label: "public" });
  });

  it("need a mandate to pay for them once they are through", async () => {
    const node = await publicNode("Paid for by a person's order");
    const res = await runAtLabel(label, "a run", () =>
      withAgent("steward", () => fundPublicWork({ payer: { kind: "run", actionId: randomUUID() }, target: { kind: "node", nodeId: node, brief: "x" }, budgetMicroUsd: OWL, agent: "steward" }))
    );
    expect(res).toMatchObject({ ok: false, code: "PAYER" });
  });
});

describe("what comes back up", () => {
  it("a petition from a run the graph pays for reaches the mandate's inbox", async () => {
    const sent = await runAtLabel("public", "a run", () => petitionAPrivateGraph({ grantId: mandate, askedMicroUsd: 4 * OWL, plan: "Read the two trials.", nodeId: null }));
    expect(sent).toBe(true);
    expect((await told())[0]).toMatch(/asks for 4 owls more[\s\S]*Read the two trials/);
  });
});

describe("a graph that offered wordings before its gate started with the Redactor", () => {
  it("keeps a person deciding, as its own setting", async () => {
    await set({ propose_new_nodes: true });
    const modes = () => system(() => rawQuery<{ mode: string }>(`SELECT mode FROM gate_settings WHERE kind = 'proposal' AND ended_at IS NULL AND sensitivity_label = $1`, [label]));
    const carry = readFileSync(new URL("../../src/db/migrations/0255_private_graph_funding.sql", import.meta.url), "utf8").split("--> statement-breakpoint").at(-1)!;
    expect(await modes()).toEqual([]);
    await system(() => rawQuery(carry));
    await system(() => rawQuery(carry));
    expect(await modes()).toEqual([{ mode: "person" }]);
    expect(await set({})).toMatchObject({ mode: "person" });
  });
});
