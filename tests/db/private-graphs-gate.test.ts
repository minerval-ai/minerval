/**
 * A private graph's gate to the public graph (docs/private-graphs.md, "What
 * leaves a graph"), against the real app started with PRIVATE_GRAPHS on, the
 * real tables and the database's own enforcement.
 *
 *  - Nothing is offered until an administrator of the graph turns the flow
 *    on, and then only nodes made from then on.
 *  - The wordings of one look are one item at the gate, under the policy a
 *    graph's boundary starts from, and the Redactor's run is paid from the
 *    owner's balance.
 *  - A wording that comes through as written is filed at `public` as a
 *    proposed node by the graph's own contributor, not its owner. One a
 *    passage was removed from is not proposed; one the Redactor holds or
 *    refers waits, and the owner decides it.
 *  - Where the gate is set to a person, nothing goes until the owner has
 *    decided it.
 *  - An admitted proposal's node is the graph's node from then on; one not
 *    admitted stays in the graph.
 *  - With a waiting time set, what the Redactor lets through waits that
 *    long, the owner can keep a wording until then, and the rest goes when
 *    the time is over.
 *  - Nobody else is shown any of it, and the deployment's own release
 *    routes still make no boundary with a graph's label.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "private-graphs-gate-web-tier-key";

vi.hoisted(() => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_open_gate`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  process.env.PRIVATE_GRAPHS = "on";
  process.env.API_KEYS = "private-graphs-gate-web-tier-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROVIDER_LABELS;
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.CONTRIBUTION_RATE_LIMIT_PER_HOUR = "0";
  process.env.NEW_CONTRIBUTOR_RATE_LIMIT_PER_HOUR = "0";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import { runAtLabel, withAgent } from "../../src/llm/usage-context.js";
import { executeRedactorTool } from "../../src/llm/tools/redactor-tools.js";
import { followGraphGates } from "../../src/services/graph-gate-service.js";
import { offerOwnNodes } from "../../src/services/public-contribution-service.js";
import { BoundaryRefused, GRAPH_GATE_CATEGORIES, savePolicyVersion } from "../../src/services/redaction-policy.js";
import { creditOwls, OWL } from "./helpers.js";

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and removes rows at every label.", fn);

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

async function nodeAt(label: string, text: string): Promise<string> {
  const [row] = await system(() => rawQuery<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [text, label]));
  return row!.id;
}

/** An agent at the label proposes these nodes to the public graph. */
const offer = async (label: string, nodeIds: string[]) => runAtLabel(label, "a run", () => withAgent("steward", () => offerOwnNodes(nodeIds)));
const redactor = async (label: string, item: string, name: string, input: Record<string, unknown> = {}) =>
  JSON.parse(await runAtLabel(label, "a redactor's run", () => withAgent("redactor", () => executeRedactorTool(name, input, { pageId: item })))) as Record<string, any>;

const gateOf = async (person: Person, graph: string) => {
  const res = await as(person, { url: `/private-graphs/${graph}/gate` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().gate as Record<string, any>;
};
const proposalOf = (gate: Record<string, any>, nodeId: string) => (gate.proposals as Array<Record<string, any>>).find((p) => p.node_id === nodeId);
const itemOf = async (nodeId: string) =>
  (await system(() => rawQuery<{ item_id: string | null }>(`SELECT item_id FROM graph_proposals WHERE node_id = $1`, [nodeId])))[0]?.item_id ?? null;

let alice: Person;
let bob: Person;
let graphId: string;
let base: string;
const tag = randomUUID().slice(0, 8);

beforeAll(async () => {
  setNoContextSessionForTests(null);
  resetProviderClearanceForTests();
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  alice = await signIn("gate-alice");
  bob = await signIn("gate-bob");
  const made = await as(alice, { method: "POST", url: "/private-graphs", payload: { acts_in_public: false } });
  expect(made.statusCode, made.body).toBe(201);
  graphId = made.json().graph.id;
  base = made.json().graph.labels[0].name;
});

afterAll(async () => {
  await app?.close();
  setNoContextSessionForTests({ role: "owner", label: "public" });
});

describe("a private graph's gate to the public graph", () => {
  it("starts with the Redactor deciding and the policy a graph's boundary starts from, and sends nothing its owner has not allowed", async () => {
    const before = await nodeAt(base, `Made before its agents could act there ${tag}.`);
    const gate = await gateOf(alice, graphId);
    expect(gate).toMatchObject({ acts_in_public: false, mode: "redactor", view_mode: "person", destination: { label: "public", in_words: "the public graph" }, you_administer: true });
    expect(gate.boundaries).toHaveLength(1);
    expect(gate.boundaries[0].policy.categories.map((c: any) => c.name)).toEqual(GRAPH_GATE_CATEGORIES.map((c) => c.name));
    expect(gate.boundaries[0].policy.refer_when.length).toBeGreaterThan(0);
    expect(await offer(base, [before])).toMatchObject({ ok: false, message: expect.stringMatching(/owner has set it/) });
    expect(await followGraphGates()).toMatchObject({ offered: 0 });
    expect(await itemOf(before)).toBeNull();

    // Another person is shown none of it, and sets none of it.
    expect((await as(bob, { url: `/private-graphs/${graphId}/gate` })).statusCode).toBe(404);
    expect((await as(bob, { method: "PUT", url: `/private-graphs/${graphId}/gate`, payload: { acts_in_public: true } })).statusCode).toBe(404);

    // Allowed, its agents propose what they judge worth proposing, and nothing goes by itself.
    const set = await as(alice, { method: "PUT", url: `/private-graphs/${graphId}/gate`, payload: { acts_in_public: true, mode: "redactor" } });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().gate).toMatchObject({ acts_in_public: true, mode: "redactor" });
    expect(await followGraphGates()).toMatchObject({ offered: 0 });
    expect(await itemOf(before)).toBeNull();
  });

  it("the deployment's own release routes still make no boundary with a graph's label", async () => {
    await expect(savePolicyVersion({ boundary: { from: base, to: "public" }, categories: [], savedBy: null })).rejects.toBeInstanceOf(BoundaryRefused);
    await expect(savePolicyVersion({ boundary: { from: base, to: null }, categories: [], savedBy: null, ofGraphGate: true })).rejects.toBeInstanceOf(BoundaryRefused);
  });

  let plain: string;
  let removed: string;
  let held: string;
  let referred: string;

  it("puts the nodes offered since the last look as one item, and waits for funds until the owner's balance covers the Redactor's run", async () => {
    plain = await nodeAt(base, `Reservoir levels in the region fell in 2022 ${tag}.`);
    removed = await nodeAt(base, `The supplier Acme Hydro missed its 2022 delivery ${tag}.`);
    held = await nodeAt(base, `Our team decided to renew the contract ${tag}.`);
    referred = await nodeAt(base, `The regional utility raised prices in 2023 ${tag}.`);
    expect(await offer(base, [plain, removed, held, referred])).toMatchObject({ ok: true });
    expect(await offer(base, [plain])).toMatchObject({ ok: false, message: expect.stringMatching(/offered there already/) });
    expect(await followGraphGates()).toMatchObject({ offered: 4 });
    const item = await itemOf(plain);
    expect(item).toBeTruthy();
    for (const n of [removed, held, referred]) expect(await itemOf(n)).toBe(item);

    let gate = await gateOf(alice, graphId);
    expect(proposalOf(gate, plain)).toMatchObject({ standing: "waiting_for_funds" });

    await creditOwls(alice.id, 50 * OWL);
    await followGraphGates();
    gate = await gateOf(alice, graphId);
    expect(proposalOf(gate, plain)).toMatchObject({ standing: "with_the_redactor" });
    // Nothing is at `public` yet.
    const filed = await system(() => rawQuery(`SELECT 1 FROM contributions WHERE proposed_canonical_form LIKE $1`, [`%${tag}%`]));
    expect(filed).toHaveLength(0);
  });

  it("files what comes through as written by the graph's contributor, and keeps back what was removed from, held or referred", async () => {
    const item = (await itemOf(plain))!;
    const page = await redactor(base, item, "get_page_to_redact");
    expect(JSON.stringify(page)).toContain("is proposed on the other side as a new node");
    const partOf = (text: string) => (page.parts as Array<{ part: number; text: string }>).find((p) => p.text.includes(text))!.part;
    const category = GRAPH_GATE_CATEGORIES[1]!.name;
    expect((await redactor(base, item, "redact", { part: partOf("Acme Hydro"), passage: "Acme Hydro", category, note: "Named only in the owner's contract." })).success).toBe(true);
    expect((await redactor(base, item, "hold_part", { part: partOf("Our team"), reason: "policy", note: "The wording is the owner's own decision." })).success).toBe(true);
    expect((await redactor(base, item, "refer_to_person", { part: partOf("regional utility"), recommends: "let_through", note: "Whether the price rise is public is unclear." })).success).toBe(true);
    expect((await redactor(base, item, "finish_redaction", { least_sure: [] })).success).toBe(true);

    const gate = await gateOf(alice, graphId);
    expect(proposalOf(gate, plain)).toMatchObject({ standing: "proposed" });
    expect(proposalOf(gate, removed)).toMatchObject({ standing: "not_proposed" });
    expect(proposalOf(gate, held)).toMatchObject({ standing: "held" });
    expect(proposalOf(gate, held)!.note).toMatch(/Held by the Redactor/);
    expect(proposalOf(gate, referred)).toMatchObject({ standing: "referred_to_you" });
    expect(proposalOf(gate, referred)!.note).toMatch(/let it through.*unclear/);

    const filed = await system(() =>
      rawQuery<{ contributor_id: string; contribution_type: string; sensitivity_label: string; text: string; assess_on_accept: boolean; name: string }>(
        `SELECT c.contributor_id, c.contribution_type, c.sensitivity_label, c.proposed_canonical_form AS text, c.assess_on_accept, k.display_name AS name
           FROM contributions c JOIN contributors k ON k.id = c.contributor_id WHERE c.proposed_canonical_form LIKE $1`,
        [`%${tag}%`]
      )
    );
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ contribution_type: "propose_claim", sensitivity_label: "public", assess_on_accept: false, text: `Reservoir levels in the region fell in 2022 ${tag}.` });
    expect(filed[0]!.contributor_id).not.toBe(alice.id);
    expect(filed[0]!.name).toBe(gate.acts_as.name);
    expect(filed[0]!.name).not.toContain(base.split("-")[0]!);
  });

  it("the owner decides what the Redactor held or referred, and what is proposed is not decided again", async () => {
    const referredId = proposalOf(await gateOf(alice, graphId), referred)!.id;
    const heldId = proposalOf(await gateOf(alice, graphId), held)!.id;
    const byBob = await as(bob, { method: "POST", url: `/private-graphs/${graphId}/gate/decisions`, payload: { proposal_id: referredId, decision: "propose" } });
    expect(byBob.statusCode).toBe(404);

    const go = await as(alice, { method: "POST", url: `/private-graphs/${graphId}/gate/decisions`, payload: { proposal_id: referredId, decision: "propose" } });
    expect(go.statusCode, go.body).toBe(200);
    expect(go.json()).toMatchObject({ standing: "proposed" });
    const again = await as(alice, { method: "POST", url: `/private-graphs/${graphId}/gate/decisions`, payload: { proposal_id: referredId, decision: "keep" } });
    expect(again.statusCode).toBe(409);

    // The Redactor's hold is the owner's to lift.
    const lifted = await as(alice, { method: "POST", url: `/private-graphs/${graphId}/gate/decisions`, payload: { proposal_id: heldId, decision: "propose" } });
    expect(lifted.statusCode, lifted.body).toBe(200);
    expect(lifted.json()).toMatchObject({ standing: "proposed" });
  });

  it("an admitted proposal's node is the graph's node from then on, and one not admitted stays in the graph", async () => {
    const [toAdmit] = await system(() => rawQuery<{ contribution_id: string }>(`SELECT contribution_id FROM graph_proposals WHERE node_id = $1`, [plain]));
    const [toRefuse] = await system(() => rawQuery<{ contribution_id: string }>(`SELECT contribution_id FROM graph_proposals WHERE node_id = $1`, [referred]));
    // Review at `public`: the first was matched to a node that says the same in other words, the second was not admitted.
    const became = await nodeAt("public", `In 2022 the region's reservoirs were lower than the year before ${tag}.`);
    await system(async () => {
      await rawQuery(`UPDATE contributions SET review_status = 'accepted', claim_id = $2, admitted_stance = 'affirms' WHERE id = $1`, [toAdmit!.contribution_id, became]);
      await rawQuery(`UPDATE contributions SET review_status = 'rejected' WHERE id = $1`, [toRefuse!.contribution_id]);
    });
    expect(await followGraphGates()).toMatchObject({ settled: 2 });
    const gate = await gateOf(alice, graphId);
    expect(proposalOf(gate, plain)).toMatchObject({ standing: "admitted", became_node_id: became });
    expect(proposalOf(gate, referred)).toMatchObject({ standing: "not_admitted" });
    const [mine] = await system(() => rawQuery<{ state: string; merged_into: string | null; sensitivity_label: string }>(`SELECT state, merged_into, sensitivity_label FROM claims WHERE id = $1`, [plain]));
    expect(mine).toMatchObject({ state: "merged", merged_into: became, sensitivity_label: base });
    const [theirs] = await system(() => rawQuery<{ state: string; sensitivity_label: string }>(`SELECT state, sensitivity_label FROM claims WHERE id = $1`, [became]));
    expect(theirs).toMatchObject({ state: "active", sensitivity_label: "public" });
    const [kept] = await system(() => rawQuery<{ state: string }>(`SELECT state FROM claims WHERE id = $1`, [referred]));
    expect(kept).toMatchObject({ state: "active" });
  });

  it("leaves the two apart where review found that the public node says the opposite", async () => {
    const [toMatch] = await system(() => rawQuery<{ contribution_id: string }>(`SELECT contribution_id FROM graph_proposals WHERE node_id = $1`, [held]));
    const opposite = await nodeAt("public", `Our team decided not to renew the contract ${tag}.`);
    await system(() => rawQuery(`UPDATE contributions SET review_status = 'accepted', claim_id = $2, admitted_stance = 'denies' WHERE id = $1`, [toMatch!.contribution_id, opposite]));
    await followGraphGates();
    const [mine] = await system(() => rawQuery<{ state: string }>(`SELECT state FROM claims WHERE id = $1`, [held]));
    expect(mine).toMatchObject({ state: "active" });
    expect(proposalOf(await gateOf(alice, graphId), held)).toMatchObject({ became_node_id: opposite });
  });

  it("set to a person, nothing goes until the owner has decided it, and turned off, nothing more is sent", async () => {
    const set = await as(alice, { method: "PUT", url: `/private-graphs/${graphId}/gate`, payload: { mode: "person" } });
    expect(set.json().gate).toMatchObject({ mode: "person", acts_in_public: true });
    const node = await nodeAt(base, `Groundwater recharge slowed after 2020 ${tag}.`);
    await offer(base, [node]);
    await followGraphGates();
    const item = (await itemOf(node))!;
    expect((await redactor(base, item, "finish_redaction", { least_sure: [] })).success).toBe(true);
    let gate = await gateOf(alice, graphId);
    expect(proposalOf(gate, node)).toMatchObject({ standing: "waiting_on_you" });
    const kept = await as(alice, { method: "POST", url: `/private-graphs/${graphId}/gate/decisions`, payload: { proposal_id: proposalOf(gate, node)!.id, decision: "keep", reason: "timing" } });
    expect(kept.json()).toMatchObject({ standing: "held" });
    const filed = await system(() => rawQuery(`SELECT 1 FROM contributions WHERE proposed_canonical_form LIKE $1`, [`Groundwater recharge%${tag}%`]));
    expect(filed).toHaveLength(0);

    // A run in the graph is told how the gate is set, and one at `public` is told nothing of it.
    const { graphGateNote } = await import("../../src/services/graph-gate-service.js");
    expect(await graphGateNote(base)).toMatch(/You may act on the public graph by your own judgment, as §VIII\.6 describes.*wait at this graph's gate for its administrators/s);
    expect(await graphGateNote("public")).toBe("");

    await as(alice, { method: "PUT", url: `/private-graphs/${graphId}/gate`, payload: { acts_in_public: false } });
    const later = await nodeAt(base, `Made after it was turned off ${tag}.`);
    expect(await offer(base, [later])).toMatchObject({ ok: false });
    expect(await followGraphGates()).toMatchObject({ offered: 0 });
    expect(await itemOf(later)).toBeNull();
    gate = await gateOf(alice, graphId);
    expect(gate.acts_in_public).toBe(false);
    expect(await graphGateNote(base)).toBe("This graph's owner has set it so that its agents do not act on the public graph (§VIII.6).");

    // The graph's log has each setting, and nobody else's log does.
    const log = await as(alice, { url: `/private-graphs/${graphId}/log` });
    expect(log.json().entries.filter((e: any) => e.event === "graph_gate_set").length).toBeGreaterThanOrEqual(2);
  });

  it("with a waiting time, what the Redactor lets through waits, the owner keeps one, and the rest goes when the time is over", async () => {
    const carol = await signIn("gate-carol");
    const made = await as(carol, { method: "POST", url: "/private-graphs", payload: { gate_mode: "redactor", gate_wait_hours: 24 } });
    expect(made.statusCode, made.body).toBe(201);
    const graph = made.json().graph.id as string;
    const label = made.json().graph.labels[0].name as string;
    expect(await gateOf(carol, graph)).toMatchObject({ mode: "redactor", wait_hours: 24 });
    await creditOwls(carol.id, 50 * OWL);

    const goes = await nodeAt(label, `Snowpack in the basin was below average in 2021 ${tag}.`);
    const kept = await nodeAt(label, `The basin's largest reservoir is named after my grandfather ${tag}.`);
    await offer(label, [goes, kept]);
    await followGraphGates();
    const item = (await itemOf(goes))!;
    expect(await itemOf(kept)).toBe(item);
    expect((await redactor(label, item, "finish_redaction", { least_sure: [] })).success).toBe(true);

    // Let through, and waiting: each says when it goes, and nothing is at `public`.
    let gate = await gateOf(carol, graph);
    expect(proposalOf(gate, goes)).toMatchObject({ standing: "waiting_to_go" });
    const goesAt = new Date(proposalOf(gate, goes)!.goes_at).getTime();
    expect(goesAt - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect(goesAt - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    expect(proposalOf(gate, kept)).toMatchObject({ standing: "waiting_to_go" });
    await followGraphGates();
    const filedOf = (text: string) => system(() => rawQuery(`SELECT 1 FROM contributions WHERE proposed_canonical_form LIKE $1`, [`${text}%${tag}%`]));
    expect(await filedOf("Snowpack")).toHaveLength(0);

    // It is not proposed sooner than its time, and the owner keeps one of the two.
    const sooner = await as(carol, { method: "POST", url: `/private-graphs/${graph}/gate/decisions`, payload: { proposal_id: proposalOf(gate, goes)!.id, decision: "propose" } });
    expect(sooner.statusCode).toBe(409);
    const keep = await as(carol, { method: "POST", url: `/private-graphs/${graph}/gate/decisions`, payload: { proposal_id: proposalOf(gate, kept)!.id, decision: "keep", reason: "timing" } });
    expect(keep.statusCode, keep.body).toBe(200);
    expect(keep.json()).toMatchObject({ standing: "held" });

    // The time comes: the one let through is proposed, and the one kept stays in the graph.
    await system(() => rawQuery(`UPDATE release_acts SET until = now() - interval '1 minute' WHERE page_id = $1 AND act = 'delayed'`, [item]));
    await followGraphGates();
    gate = await gateOf(carol, graph);
    expect(proposalOf(gate, goes)).toMatchObject({ standing: "proposed", goes_at: null });
    expect(proposalOf(gate, kept)).toMatchObject({ standing: "held" });
    expect(await filedOf("Snowpack")).toHaveLength(1);
    expect(await filedOf("The basin's largest reservoir")).toHaveLength(0);

    // The owner lets the kept one go after all; the waiting time has passed, so it is proposed.
    const after = await as(carol, { method: "POST", url: `/private-graphs/${graph}/gate/decisions`, payload: { proposal_id: proposalOf(gate, kept)!.id, decision: "propose" } });
    expect(after.json()).toMatchObject({ standing: "proposed" });

    // The waiting time is changed without naming the mode, and the mode without naming the waiting time.
    const none = await as(carol, { method: "PUT", url: `/private-graphs/${graph}/gate`, payload: { wait_hours: 0 } });
    expect(none.json().gate).toMatchObject({ mode: "redactor", wait_hours: 0 });
    const again = await as(carol, { method: "PUT", url: `/private-graphs/${graph}/gate`, payload: { wait_hours: 6 } });
    expect(again.json().gate).toMatchObject({ mode: "redactor", wait_hours: 6 });
    const { graphGateNote } = await import("../../src/services/graph-gate-service.js");
    expect(await graphGateNote(label)).toMatch(/the Redactor decides; what it lets through waits 6 hours/);
    const person = await as(carol, { method: "PUT", url: `/private-graphs/${graph}/gate`, payload: { mode: "person" } });
    expect(person.json().gate).toMatchObject({ mode: "person", wait_hours: 6 });
    expect((await as(carol, { method: "PUT", url: `/private-graphs/${graph}/gate`, payload: { wait_hours: 5000 } })).statusCode).toBe(400);
  });

  it("the gate's own routes serve a graph's gate to its administrators, and to nobody else", async () => {
    // A graph of its own, so that nothing above bears on it.
    const carol = await signIn("gate-carol");
    const made = await as(carol, { method: "POST", url: "/private-graphs", payload: {} });
    const graph = made.json().graph.id as string;
    const label = made.json().graph.labels[0].name as string;

    // The gate is listed to its administrator as a gate, and set as one.
    const listed = (await as(carol, { url: "/gates" })).json().gates as Array<Record<string, any>>;
    expect(listed).toHaveLength(1);
    const gate = listed[0]!;
    expect(gate).toMatchObject({ graph_id: graph, from: label, to: "public", to_in_words: "the public graph", acts_in_public: true, you_may_set: { the_gate_as_a_whole: true } });
    // It is named in words to the person asking, carries the two kinds that cross it, and is set as a whole.
    expect(gate.from_in_words).toBe("your graph");
    expect(gate.starting_positions).toEqual({ proposal: "redactor", view: "person" });
    expect(gate.views_released).toBe(0);
    expect(gate.you_may_set.for_parties).toEqual([]);
    expect(gate.flow_in_words).toMatch(/What the graph's agents send to the other side by their own judgment/);

    // What a deployment's gate has besides is not a graph's to set.
    expect((await as(carol, { method: "PUT", url: `/gates/${gate.gate_id}`, payload: { backlog_visible: true } })).json()).toMatchObject({ code: "BAD_FLOW" });
    expect((await as(carol, { method: "PUT", url: `/gates/${gate.gate_id}`, payload: { flow: "everything" } })).json()).toMatchObject({ code: "BAD_FLOW" });

    // Its setting is for proposals and the whole boundary; the Redactor reads every one.
    const set = await as(carol, { method: "PUT", url: `/gates/${gate.gate_id}/settings`, payload: { kind: "proposal", mode: "redactor", delay_hours: 6 } });
    expect(set.statusCode, set.body).toBe(200);
    expect(await gateOf(carol, graph)).toMatchObject({ mode: "redactor", wait_hours: 6 });
    expect((await as(carol, { method: "PUT", url: `/gates/${gate.gate_id}/settings`, payload: { kind: "proposal", mode: "open" } })).json()).toMatchObject({ code: "BAD_MODE" });
    expect((await as(carol, { method: "PUT", url: `/gates/${gate.gate_id}/settings`, payload: { kind: "page", mode: "person" } })).json()).toMatchObject({ code: "BAD_SCOPE" });
    await as(carol, { method: "PUT", url: `/gates/${gate.gate_id}/settings`, payload: { kind: "proposal", mode: "person" } });
    // Each change made here is in the graph's own log, as one made through the graph's route is, and so is ending one.
    const opened = await as(carol, { method: "PUT", url: `/gates/${gate.gate_id}/settings`, payload: { kind: "view", mode: "open" } });
    expect((await as(carol, { method: "DELETE", url: `/gates/settings/${opened.json().setting_id}` })).json()).toEqual({ changed: true });
    const log = (await as(carol, { url: `/private-graphs/${graph}/log` })).json();
    const said = (log.entries as any[]).filter((e) => (e.event ?? e.action) === "graph_gate_set").map((e) => e.detail);
    expect(said.slice(0, 4)).toEqual([{ view_mode: "person" }, { view_mode: "open" }, { mode: "person", wait_hours: "0" }, { mode: "redactor", wait_hours: "6" }]);

    // Its policy is saved through the policies' own route, and keeps its guidelines for asking a person when none are given.
    const before = (await gateOf(carol, graph)).boundaries[0].policy;
    const saved = await as(carol, {
      method: "PUT",
      url: "/redaction-policies",
      payload: { from_label: label, to_label: "public", categories: [{ name: "Clients", covers: "The name of a client of the practice." }] },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const after = (await gateOf(carol, graph)).boundaries[0].policy;
    expect(after.version).toBe(before.version + 1);
    expect(after.refer_when).toEqual(before.refer_when);
    const policies = (await as(carol, { url: "/redaction-policies" })).json().policies as Array<Record<string, any>>;
    expect(policies.map((p) => p.boundary_id)).toEqual([gate.gate_id]);
    expect((await as(carol, { url: `/redaction-policies/${saved.json().policy_id}` })).statusCode).toBe(200);

    // What waits on her is in the gate's queue, and she decides it there.
    const node = await nodeAt(label, `Coastal erosion doubled along the north shore ${tag}.`);
    await offer(label, [node]);
    await creditOwls(carol.id, 50 * OWL);
    await followGraphGates();
    const item = (await itemOf(node))!;
    expect((await redactor(label, item, "finish_redaction", { least_sure: [] })).success).toBe(true);
    const queue = (await as(carol, { url: "/gate/queue" })).json();
    const waiting = (queue.items as Array<Record<string, any>>).filter((i) => i.gate_id === gate.gate_id);
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting[0]).toMatchObject({ from: label, to: "public", from_in_words: "your graph", to_in_words: "the public graph" });
    const part = waiting.find((i) => i.part !== null && i.part !== undefined) ?? waiting[0]!;
    const decided = await as(carol, {
      method: "POST",
      url: "/gate/decisions",
      payload: { items: [{ item_id: item, part: null, decision: "consent" }, { item_id: item, part: part.part, decision: "consent" }] },
    });
    expect(decided.statusCode, decided.body).toBe(200);
    await followGraphGates();
    expect(proposalOf(await gateOf(carol, graph), node)).toMatchObject({ standing: "proposed" });

    // Somebody else is shown none of it and may do none of it: not the gate, its policy, its queue or its setting.
    expect((await as(bob, { url: "/gates" })).json().gates).toEqual([]);
    expect((await as(bob, { url: "/redaction-policies" })).json().policies).toEqual([]);
    expect((await as(bob, { url: `/redaction-policies/${saved.json().policy_id}` })).statusCode).toBe(404);
    expect((await as(bob, { url: "/gate/queue" })).json()).toMatchObject({ code: "NO_GRAPH_OF_YOURS" });
    expect((await as(bob, { method: "PUT", url: `/gates/${gate.gate_id}/settings`, payload: { kind: "proposal", mode: "redactor" } })).statusCode).toBe(403);
    expect((await as(bob, { method: "PUT", url: "/redaction-policies", payload: { from_label: label, to_label: "public", categories: [] } })).statusCode).toBe(403);
    // The owner of another graph administers a graph, and still not this one.
    expect(((await as(alice, { url: "/gates" })).json().gates as Array<Record<string, any>>).map((g) => g.graph_id)).toEqual([graphId]);
    expect((await as(alice, { method: "PUT", url: `/gates/${gate.gate_id}/settings`, payload: { kind: "proposal", mode: "redactor" } })).json()).toMatchObject({ code: "NOT_YOURS_TO_SET" });
    expect((await as(alice, { method: "PUT", url: "/redaction-policies", payload: { from_label: label, to_label: "public", categories: [] } })).json()).toMatchObject({ code: "UNKNOWN_LABEL" });
    const notHers = await as(alice, { method: "POST", url: "/gate/decisions", payload: { items: [{ item_id: item, part: part.part, decision: "hold", reason: "timing" }] } });
    expect(JSON.stringify(notHers.json())).toMatch(/not yours to act on|No item/);
    expect(await system(() => rawQuery(`SELECT 1 FROM release_acts WHERE page_id = $1 AND actor_id = $2`, [item, alice.id]))).toHaveLength(0);

    // The routes that move pages between a deployment's labels are not on an open graph.
    expect((await as(carol, { url: "/releases" })).statusCode).toBe(404);
    expect((await as(carol, { url: "/gate/items" })).statusCode).toBe(404);
  });

  it("from a key, a graph's gate is read and is not set or decided at", async () => {
    const key = await as(alice, { method: "POST", url: "/api-keys", payload: { name: "gate key" } });
    expect(key.statusCode, key.body).toBe(201);
    const secret = (key.json().key ?? key.json().api_key?.key ?? key.json().plaintext) as string;
    expect(typeof secret, key.body).toBe("string");
    const withKey = (request: { method?: string; url: string; payload?: unknown }) =>
      app.inject({ method: (request.method ?? "GET") as "GET", url: request.url, headers: { "x-api-key": secret }, ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}) });
    const listed = (await withKey({ url: "/gates" })).json().gates as Array<Record<string, any>>;
    expect(listed.map((g) => g.graph_id)).toEqual([graphId]);
    const refused = await withKey({ method: "PUT", url: `/gates/${listed[0]!.gate_id}/settings`, payload: { kind: "proposal", mode: "redactor" } });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json()).toMatchObject({ code: "SESSION_REQUIRED" });
    expect((await withKey({ method: "PUT", url: `/gates/${listed[0]!.gate_id}`, payload: { flow: "everything" } })).json()).toMatchObject({ code: "SESSION_REQUIRED" });
    expect((await withKey({ method: "PUT", url: "/redaction-policies", payload: { from_label: base, to_label: "public", categories: [] } })).json()).toMatchObject({ code: "SESSION_REQUIRED" });
  });

  it("a graph is made with its agents acting there, unless the request says otherwise", async () => {
    const made = await as(bob, { method: "POST", url: "/private-graphs", payload: {} });
    expect(made.statusCode, made.body).toBe(201);
    expect(await gateOf(bob, made.json().graph.id)).toMatchObject({ acts_in_public: true, named_in_public: false, declared_stake: null, mode: "redactor", wait_hours: 0 });
  });
});
