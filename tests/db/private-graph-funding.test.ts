/**
 * What a private graph's agents do on the public graph (constitution §VIII.5,
 * §VIII.6; docs/private-graphs.md, "Acting on the public graph"), against
 * the real app and the database's own enforcement.
 *
 *  - Nothing is done where the graph's owner has turned it off.
 *  - A payment with no words of its own is placed at once: the pass is at
 *    `public`, tells its Steward nothing of who pays, and counts against the
 *    paying mandate here.
 *  - A brief, and a new mandate's terms, go through the graph's gate first.
 *    Through as written the payment is placed; with a passage removed or a
 *    part held it is not, and the mandate that pays is told.
 *  - A payment for a node proposed there waits until the node is admitted.
 *  - A contribution passes the gate, is filed by the graph's contributor, is
 *    reviewed at the mandate's cost, and its outcome is told here.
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
import { withPublicActs } from "../../src/llm/public-acts.js";
import { noteMinted } from "../../src/llm/minted-nodes.js";
import { payAPublicMandate } from "../../src/llm/tools/public-payments.js";
import { executeMandateOperationsTool } from "../../src/llm/agents/program-officer.js";
import { executeSpendTool, getSpendToolDefinitions } from "../../src/llm/tools/spend-tools.js";
import { offerOwnNodes } from "../../src/services/public-contribution-service.js";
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
const atWork = async <T>(fn: () => Promise<T>) => (await runAtLabel(label, "a sitting", () => withAgent("grantmaker", fn))) as T;
/** What a mandate pays for: a pass on a node, money behind a mandate, or a new mandate. */
const pay = (input: { node_id?: string; mandate_id?: string; new_mandate?: { title: string; objective: string }; owls: number; brief?: string; reason: string }) =>
  atWork(async () => {
    if (input.node_id) {
      const res = await fundPublicWork({ payer: { kind: "grant", grantId: mandate }, target: { kind: "node", nodeId: input.node_id, brief: input.brief }, budgetMicroUsd: input.owls * OWL, reason: input.reason, agent: "grantmaker" });
      return (res.ok ? { ...res, payment_id: res.fundingId } : res) as Record<string, any>;
    }
    const terms = { owls: input.owls, note: input.reason };
    return JSON.parse(
      input.mandate_id
        ? await payAPublicMandate(mandate, "regrant", { ...terms, to_mandate_id: input.mandate_id })
        : await payAPublicMandate(mandate, "spawn_mandate", { ...terms, ...input.new_mandate })
    ) as Record<string, any>;
  });
/** A tool of an agent of the graph, called through the wrapper a tool loop puts round it. */
const call = async (agent: string, name: string, input: Record<string, unknown>, own: (name: string, input: Record<string, unknown>) => Promise<string> = async () => "{}") =>
  (
    await runAtLabel(label, "a run", () =>
      withAgent(agent, async () => {
        const tools = [name, "commission"].map((n) => ({ name: n, description: "", input_schema: { type: "object" as const, properties: {} } }));
        return JSON.parse((await (await withPublicActs(tools, own)).executeTool(name, input)) as string);
      })
    )
  ) as Record<string, any>;
const contribution = (id: string) => one<{ state: string; note: string | null; item_id: string | null; contribution_id: string | null; public_node_id: string | null }>(`SELECT * FROM graph_contributions WHERE id = $1`, [id]);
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
  const graph = await as(owner, { method: "POST", url: "/private-graphs", payload: { acts_in_public: false } });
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

describe("whether a private graph's agents act on the public graph", () => {
  it("is the owner's choice", async () => {
    const node = await publicNode("A node nobody may pay for yet");
    expect(await pay({ node_id: node, owls: 2, reason: "It matters." })).toMatchObject({ ok: false, code: "NOT_ALLOWED" });
    expect((await passOn(node)).n).toBe(0);
    expect(await graphGateNote(label)).toMatch(/do not act on the public graph/);

    expect(await set({ acts_in_public: true, declared_stake: "Sells monitoring software." })).toMatchObject({ acts_in_public: true, named_in_public: false, declared_stake: "Sells monitoring software." });
    expect(await graphGateNote(label)).toMatch(/You may act on the public graph by your own judgment.*as a private graph, not by name/);
    const log = (await as(owner, { url: `/private-graphs/${graphId}/log` })).json().entries as any[];
    expect(JSON.stringify(log)).toContain("acts_in_public");
  });

  it("gives the tools an agent has `public`, at the graph's labels, where the owner allows it, and nowhere else", async () => {
    const offered = async (at: string, agent = "steward") =>
      (await runAtLabel(at, "a run", () => withAgent(agent, async () => (await withPublicActs(getSpendToolDefinitions(), async () => "")).tools)));
    const here = await offered(label);
    expect(JSON.stringify(here.find((t) => t.name === "commission")!.input_schema)).toContain('"public"');
    expect(here.map((t) => t.name)).toContain("submit_contribution");
    expect(await offered("public")).toEqual(await runAtLabel("public", "a run", async () => getSpendToolDefinitions()));
    expect((await offered(label, "assistant")).map((t) => t.name)).not.toContain("submit_contribution");
    await set({ acts_in_public: false });
    expect(JSON.stringify(await offered(label))).not.toContain('"public":{"type":"boolean"');
    await set({ acts_in_public: true });
  });

  it("says no to a node of the graph's own that is not proposed there, and to one of its own mandates", async () => {
    const mine = (await one<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [`Ours ${tag}.`, label])).id;
    expect(await pay({ node_id: mine, owls: 2, reason: "x" })).toMatchObject({ code: "NOT_PROPOSED" });
    expect(await pay({ mandate_id: mandate, owls: 2, reason: "x" })).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("a payment with no words of its own", () => {
  it("commissions the pass at public at once, tells its Steward nothing of the payer, and counts against the mandate", async () => {
    const node = await publicNode("Interpretability tools find most planted flaws");
    const before = await committed();
    const res = await pay({ node_id: node, owls: 3, reason: "Our clients ask about this." });
    expect(res).toMatchObject({ ok: true, state: "placed" });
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
    expect(await pay({ node_id: node, owls: 3, reason: "x" })).toMatchObject({ ok: false, code: "NOT_PLACED" });
    expect(await committed()).toBe(again);
  });

  it("is refused past what the mandate holds", async () => {
    const node = await publicNode("A node too dear");
    expect(await pay({ node_id: node, owls: 5000, reason: "x" })).toMatchObject({ ok: false, code: "NOT_PLACED" });
    expect((await passOn(node)).n).toBe(0);
  });

  it("shows public readers a private graph as the funder, by name only where its owner chose that, and the stake either way", async () => {
    const shown = () => runAtLabel("public", "a reader", () => getFundingLabelForJob(mandateJob));
    expect(await shown()).toEqual({ type: "grant", label: "a mandate in a private graph", stake: "Sells monitoring software." });
    await set({ named_in_public: true });
    expect(await shown()).toEqual({ type: "grant", label: `a mandate in the private graph of Hollis ${tag}`, stake: "Sells monitoring software." });
    await set({ named_in_public: false, declared_stake: "" });
    expect(await shown()).toEqual({ type: "grant", label: "a mandate in a private graph" });
    await set({ declared_stake: "Sells monitoring software." });
  });
});

describe("words sent with a payment", () => {
  it("wait at the gate, with only the Redactor's run held for, and the pass is placed when the Redactor lets them through", async () => {
    const node = await publicNode("Red teaming finds jailbreaks that evaluations miss");
    const before = await committed();
    const res = await pay({ node_id: node, owls: 2, brief: "Does this hold for agents as well as for chat?", reason: "x" });
    expect(res).toMatchObject({ ok: true, state: "waiting" });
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
    expect(res).toMatchObject({ ok: true, state: "waiting" });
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
    expect(await pay({ mandate_id: row.to_grant_id, owls: 5, reason: "x" })).toMatchObject({ ok: true, state: "placed" });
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
            said: JSON.parse((await executeSpendTool("commission", { public: true, kind: "pass", target: bare, budget_owls: 3, brief: "" }))!),
            asks: JSON.parse((await executeSpendTool("commission", { public: true, kind: "pass", target: asked, budget_owls: 2, brief: "Is the sample large enough?" }))!),
            starts: JSON.parse((await executeSpendTool("commission", { public: true, kind: "research", target: bare, budget_owls: 1, brief: "x" }))!),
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

describe("from a mandate's own commission", () => {
  it("an entry with public is paid from the mandate and done there", async () => {
    const node = await publicNode("Entered by an officer");
    const out = JSON.parse((await atWork(() => executeMandateOperationsTool(mandate, "commission", { entries: [{ target: node, budget_owls: 2, brief: "", reason: "Two pages rest on it.", public: true }] }, { chat: false })))!);
    expect(JSON.stringify(out)).toContain('"ok":true');
    expect(await passOn(node)).toEqual({ n: 1, grant_id: mandate, label: "public" });
  });
});

describe("a payment where a person decides at the gate", () => {
  it("waits for them even with no words of its own", async () => {
    await set({ mode: "person" });
    const node = await publicNode("A person decides this one");
    const res = await pay({ node_id: node, owls: 2, reason: "x" });
    expect(res).toMatchObject({ ok: true, state: "waiting" });
    const item = (await funding(res.payment_id)).item_id!;
    const page = await redactor(item, "get_page_to_redact");
    expect(JSON.stringify(page)).toContain("2 owls for a pass on the public node");
    expect((await redactor(item, "finish_redaction", { least_sure: [] })).success).toBe(true);
    expect((await passOn(node)).n).toBe(0);
    const yes = await as(owner, { method: "POST", url: "/gate/decisions", payload: { items: [{ item_id: item, part: null, decision: "consent" }, { item_id: item, part: page.parts[0].part, decision: "consent" }] } });
    expect(yes.statusCode, yes.body).toBe(200);
    await followGraphGates();
    expect((await passOn(node)).n).toBe(1);
    await set({ mode: "redactor" });
  });
});

describe("a node of the graph proposed there", () => {
  const ownNode = async (text: string) => (await one<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [`${text} ${tag}.`, label])).id;
  const proposal = (nodeId: string) => one<{ item_id: string; contribution_id: string; state: string; grant_id: string }>(`SELECT * FROM graph_proposals WHERE node_id = $1`, [nodeId]);

  it("is proposed by the tool that makes it, and a payment for it waits until it is admitted as the public node it became", async () => {
    const mine = await ownNode("Labs publish fewer incident reports than they file");
    const said = await call("steward", "add_decomposition_edge", { public: true }, async (_n, input) => {
      expect(input).not.toHaveProperty("public");
      noteMinted(mine);
      return JSON.stringify({ success: true });
    });
    expect(said.success).toBe(true);
    expect(said.public).toMatch(/wording, and nothing else of it/);
    const nothing = await call("steward", "add_decomposition_edge", { public: true }, async () => JSON.stringify({ success: true }));
    expect(nothing.public).toMatch(/No node was made/);

    const res = await pay({ node_id: mine, owls: 2, reason: "Our page rests on it." });
    expect(res).toMatchObject({ ok: true, state: "waiting" });
    await followGraphGates();
    const { item_id } = await proposal(mine);
    expect((await redactor(item_id, "finish_redaction", { least_sure: [] })).success).toBe(true);
    const { contribution_id } = await proposal(mine);
    expect(contribution_id).toBeTruthy();
    const became = await publicNode("AI labs file more incident reports than they publish");
    await system(() => rawQuery(`UPDATE contributions SET review_status = 'accepted', claim_id = $2, admitted_stance = 'affirms' WHERE id = $1`, [contribution_id, became]));
    await followGraphGates();
    expect(await funding(res.payment_id)).toMatchObject({ state: "placed", node_id: became });
    expect(await passOn(became)).toEqual({ n: 1, grant_id: mandate, label: "public" });
  });

  it("not admitted, nothing is paid for it", async () => {
    const mine = await ownNode("The office plant is thriving");
    expect(await atWork(() => offerOwnNodes([mine]))).toMatchObject({ ok: true });
    const res = await pay({ node_id: mine, owls: 2, reason: "x" });
    await followGraphGates();
    expect((await redactor((await proposal(mine)).item_id, "finish_redaction", { least_sure: [] })).success).toBe(true);
    await system(async () => rawQuery(`UPDATE contributions SET review_status = 'rejected' WHERE id = $1`, [(await proposal(mine)).contribution_id]));
    await followGraphGates();
    expect(await funding(res.payment_id)).toMatchObject({ state: "not_placed" });
  });
});

describe("a contribution from the graph", () => {
  it("passes the gate, is filed in the graph's contributor's name at the mandate's cost, and its outcome is told here", async () => {
    const node = await publicNode("Red teaming budgets doubled");
    const said = await runAtLabel(label, "a pass", () =>
      withAgent("steward", async () => {
        const w = await withPublicActs(getSpendToolDefinitions(), async () => "{}");
        const own = (await one<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [`A page that rests on it ${tag}.`, label])).id;
        const pass = await commissionNodePass({ payer: { kind: "grant", grantId: mandate }, claimId: own, budgetMicroUsd: 3 * OWL, brief: "x", commissionedBy: "grantmaker" });
        if (!pass.ok) throw new Error(pass.message);
        return withPassBudget({ microUsd: 3 * OWL, source: "a commission", funding: { actionId: pass.actionId } }, async () =>
          JSON.parse((await w.executeTool("submit_contribution", { public: true, contribution_type: "challenge", claim_id: node, content: "The two surveys it rests on asked different questions, so their totals cannot be compared.", evidence_urls: ["https://example.org/survey"] })) as string)
        );
      })
    );
    const made = said.value as Record<string, any>;
    expect(made, made.message).toMatchObject({ success: true });
    const row = await contribution(made.id);
    const page = await redactor(row.item_id!, "get_page_to_redact");
    expect(JSON.stringify(page)).toContain("asked different questions");
    expect(JSON.stringify(page)).toContain("https://example.org/survey");
    expect((await redactor(row.item_id!, "finish_redaction", { least_sure: [] })).success).toBe(true);
    const filed = await contribution(made.id);
    expect(filed).toMatchObject({ state: "filed" });
    const there = await one<Record<string, any>>(`SELECT c.*, k.display_name FROM contributions c JOIN contributors k ON k.id = c.contributor_id WHERE c.id = $1`, [filed.contribution_id]);
    expect(there).toMatchObject({ sensitivity_label: "public", claim_id: node, funded_by_job_id: mandateJob });
    expect(there.display_name).toMatch(/^A private graph \([0-9a-f]{8}\)$/);
    expect(JSON.stringify(there)).not.toContain(label);

    await system(() => rawQuery(`UPDATE contributions SET review_status = 'accepted' WHERE id = $1`, [filed.contribution_id]));
    await followGraphGates();
    expect(await contribution(made.id)).toMatchObject({ state: "accepted" });
    const gate = (await as(owner, { url: `/private-graphs/${graphId}/gate` })).json().gate;
    expect(gate.public_contributions[0]).toMatchObject({ id: made.id, state: "accepted", node_id: node });
  });

  it("is checked against what public readers read, and with a passage removed is not filed", async () => {
    const mine = (await one<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [`Read only here ${tag}.`, label])).id;
    expect(await call("steward", "submit_contribution", { public: true, contribution_type: "challenge", claim_id: mine, content: "x" })).toMatchObject({ success: false });
    expect(await call("steward", "submit_contribution", { contribution_type: "challenge", claim_id: mine, content: "x" }, async () => '{"ran":true}')).toEqual({ ran: true });

    const node = await publicNode("Bounties find real flaws");
    const asked = await call("steward", "file_request", { public: true, title: "Bounty records", ask: "Ask Acme Hydro for its bounty payouts.", why: "They would settle it.", satisfied_by: "A table.", claim_ids: [node] });
    expect(asked, asked.message).toMatchObject({ success: true });
    const item = (await contribution(asked.id)).item_id!;
    const page = await redactor(item, "get_page_to_redact");
    const part = (page.parts as Array<{ part: number; text: string }>).find((p) => p.text.includes("Acme Hydro"))!.part;
    expect((await redactor(item, "redact", { part, passage: "Acme Hydro", category: GRAPH_GATE_CATEGORIES[1]!.name, note: "A client." })).success).toBe(true);
    expect((await redactor(item, "finish_redaction", { least_sure: [] })).success).toBe(true);
    expect(await contribution(asked.id)).toMatchObject({ state: "not_filed", contribution_id: null });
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
    await system(() => rawQuery(`UPDATE private_graphs SET proposes_new_nodes = true WHERE id = $1`, [graphId]));
    await system(() => rawQuery(`DELETE FROM gate_settings WHERE sensitivity_label = $1`, [label]));
    const modes = () => system(() => rawQuery<{ mode: string }>(`SELECT mode FROM gate_settings WHERE kind = 'proposal' AND ended_at IS NULL AND sensitivity_label = $1`, [label]));
    const carry = readFileSync(new URL("../../src/db/migrations/0255_acts_in_public.sql", import.meta.url), "utf8").split("--> statement-breakpoint").at(-1)!;
    expect(await modes()).toEqual([]);
    await system(() => rawQuery(carry));
    await system(() => rawQuery(carry));
    expect(await modes()).toEqual([{ mode: "person" }]);
    expect(await set({})).toMatchObject({ mode: "person" });
  });
});
