/**
 * A selection of nodes going down through a gate as themselves (#1363;
 * docs/the-gate.md, "A selection"), against a real database with its wall
 * up. Labels as in the-gate.test.ts: finance (`r3-c`) reads company
 * (`r3-a`), which reads `public`. No model runs: the Redactor's tools are
 * driven at the item's label as its run would call them, and embeddings
 * are a fixed vector, so that an arriving node and the company's own node
 * are as alike as two nodes can be.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const ALIKE = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));
vi.mock("../../src/services/embedding-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/embedding-service.js")>()),
  generateEmbedding: vi.fn(async () => ALIKE),
  generateEmbeddings: vi.fn(async (texts: string[]) => texts.map(() => ALIKE)),
}));

import { rawQuery } from "../../src/db/client.js";
import { runAtLabel, withAgent } from "../../src/llm/usage-context.js";
import { executeRedactorTool } from "../../src/llm/tools/redactor-tools.js";
import { resetAllocationPolicyCache } from "../../src/services/allocation-policy-service.js";
import { offerToGate } from "../../src/services/gate-service.js";
import { arrivedOn, makeSelection } from "../../src/services/gate-selection.js";
import { startGatesWithTheRedactor } from "./gate-starting.js";
import { A, C, asPerson, at, seedNode, system, unwall, wall } from "./review-3-common.js";

const COMPANY = A;
const FINANCE = C;
const SECRET = "8,812,400 in the escrow account";
const id: Record<string, string> = {};
let restore: () => void = () => undefined;

const redactor = async (item: string, name: string, input: Record<string, unknown> = {}) =>
  JSON.parse(await runAtLabel(FINANCE, "a redactor's run", () => withAgent("redactor", () => executeRedactorTool(name, input, { pageId: item })))) as Record<string, any>;
const atCompany = <T>(fn: () => Promise<T>) => asPerson([COMPANY, "public"], fn);
const everyRow = <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => system(() => rawQuery<T>(sql, params));
const offer = () => at(FINANCE, () => offerToGate({ kind: "selection", fromLabel: FINANCE, toLabel: COMPANY, subject: { selectionId: id.selection! } }));

async function assess(node: string, summary: string, reasoning: string): Promise<void> {
  await system(async () => {
    await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1 AND sensitivity_label = $2`, [node, FINANCE]);
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, claim_credence, summary, reasoning_trace, model, is_current, sensitivity_label)
       VALUES ($1, 'supported', 0.8, 0.85, $2, $3, 'a-model', true, $4)`,
      [node, summary, reasoning, FINANCE]
    );
  });
}

beforeAll(async () => {
  restore = startGatesWithTheRedactor();
  await wall();
  await system(async () => {
    const [existing] = await rawQuery<{ id: string }>(`SELECT id FROM parties WHERE is_own_organization`);
    id.org = existing?.id ?? (await rawQuery<{ id: string }>(`INSERT INTO parties (name, is_own_organization) VALUES ('The organization', true) RETURNING id`))[0]!.id;
    if (!existing) id.orgMadeHere = "yes";
  });
  // The reserve node and the node under it are finance's; the public node is one finance's work rests on.
  id.reserve = await seedNode(FINANCE, "The reserve covers the liability");
  id.under = await seedNode(FINANCE, "The counterparty is Northwind Trading");
  id.publicPremise = await seedNode("public", "Reserve rules require cover at 100 percent");
  id.companyOwn = await seedNode(COMPANY, "The company's reserve is adequate");
  await system(async () => {
    await rawQuery(`UPDATE claims SET embedding = $2::vector WHERE id = $1`, [id.companyOwn, `[${ALIKE.join(",")}]`]);
    const [toUnder] = await rawQuery<{ id: string }>(
      `INSERT INTO claim_relationships (parent_claim_id, child_claim_id, relation_type, reasoning, sensitivity_label) VALUES ($1, $2, 'requires', 'The cover depends on who holds it.', $3) RETURNING id`,
      [id.reserve, id.under, FINANCE]
    );
    const [toRule] = await rawQuery<{ id: string }>(
      `INSERT INTO claim_relationships (parent_claim_id, child_claim_id, relation_type, reasoning, sensitivity_label) VALUES ($1, $2, 'supports', 'The rule sets the bar the reserve is measured against.', $3) RETURNING id`,
      [id.reserve, id.publicPremise, FINANCE]
    );
    id.toUnder = toUnder!.id;
    id.toRule = toRule!.id;
    const [argument] = await rawQuery<{ id: string }>(
      `INSERT INTO arguments (claim_id, stance, name, content, created_by, sensitivity_label) VALUES ($1, 'for', 'From the rule', 'The rule requires full cover, and the ledger shows it.', 'steward', $2) RETURNING id`,
      [id.reserve, FINANCE]
    );
    id.argument = argument!.id;
    await rawQuery(`INSERT INTO argument_subclaims (argument_id, relationship_id, sensitivity_label) VALUES ($1, $2, $3), ($1, $4, $3)`, [id.argument, id.toRule, FINANCE, id.toUnder]);
    await rawQuery(
      `INSERT INTO argument_evaluations (argument_id, verdict, decisive, content, is_current, sensitivity_label) VALUES ($1, 'likely', false, 'The inference holds if the ledger is right.', true, $2)`,
      [id.argument, FINANCE]
    );
  });
  await assess(id.reserve, "Supported, on the ledger.", `The ledger shows ${SECRET}.\n\nThat exceeds the liability.`);
  id.selection = await system(() => makeSelection({ nodeIds: [id.reserve!, id.under!, id.publicPremise!], label: FINANCE, madeBy: null, holding: ["direct"] }));
  resetAllocationPolicyCache();
}, 180_000);

afterAll(async () => {
  restore();
  await system(async () => {
    await rawQuery(`DELETE FROM curation_requests WHERE anchor_claim_id IN (SELECT row_id FROM gate_arrivals WHERE sensitivity_label = $1)`, [COMPANY]);
    await rawQuery(`DELETE FROM arrived_judgments WHERE sensitivity_label = $1`, [COMPANY]);
    await rawQuery(`DELETE FROM gate_arrivals WHERE sensitivity_label = $1`, [COMPANY]);
    await rawQuery(`DELETE FROM gate_selections WHERE sensitivity_label = $1`, [FINANCE]);
  }).catch((err: unknown) => console.warn("[gate-selection] cleanup:", err instanceof Error ? err.message : err));
  await unwall([id.publicPremise!].filter(Boolean));
  if (id.orgMadeHere) await system(() => rawQuery(`DELETE FROM parties WHERE id = $1`, [id.org])).catch(() => undefined);
  resetAllocationPolicyCache();
}, 180_000);

describe("a selection of nodes, finance to company", () => {
  it("is composed of the rows' text fields as parts, with the structure always shown under keys that name nothing", async () => {
    const offered = (await offer())!;
    expect(offered.state).toBe("waiting");
    id.item = offered.item_id;
    const page = await redactor(offered.item_id, "get_page_to_redact");
    const header = page.always_released as Record<string, any>;
    // The public node is not carried: company reads it already, and the edge to it names it by its id.
    expect(header.nodes).toHaveLength(2);
    expect(header.not_shown.nodes).toBe(1);
    expect(header.edges.map((e: any) => e.child)).toContainEqual({ reads: id.publicPremise });
    // No id of finance's rows is shown; a node of the selection is named by its key.
    const shown = JSON.stringify(header);
    for (const row of [id.reserve, id.under, id.toUnder, id.toRule, id.argument, id.selection]) expect(shown).not.toContain(row);
    expect(page.parts.map((p: any) => p.kind)).toEqual(["wording", "summary", "reasoning", "reasoning", "wording", "subclaim", "subclaim", "argument_name", "argument", "evaluation"]);
  });

  it("arrives as rows of the same kinds at company, with what was removed marked and a held node left out", async () => {
    const page = await redactor(id.item!, "get_page_to_redact");
    const part = (text: string) => page.parts.find((p: any) => p.text.includes(text)).part as number;
    expect((await redactor(id.item!, "redact", { part: part(SECRET), passage: SECRET, category: "commercial figures", note: "An account balance." })).success).toBe(true);
    expect((await redactor(id.item!, "hold_part", { part: part("Northwind"), reason: "confidentiality", note: "Names a counterparty." })).success).toBe(true);
    expect((await redactor(id.item!, "finish_redaction", { least_sure: [] })).success).toBe(true);

    const arrived = await everyRow<{ row_table: string; row_id: string; held: Record<string, number> }>(
      `SELECT row_table, row_id, held FROM gate_arrivals WHERE sensitivity_label = $1 ORDER BY row_table`,
      [COMPANY]
    );
    const nodes = arrived.filter((a) => a.row_table === "claims");
    // The reserve node arrived; the node whose wording is held did not, and the reserve node says an edge was held back with it.
    expect(nodes).toHaveLength(1);
    id.arrived = nodes[0]!.row_id;
    expect(nodes[0]!.held).toMatchObject({ edges: 1 });
    const [node] = await atCompany(() => rawQuery<{ text: string; created_by: string; steward_state: string }>(`SELECT text, created_by, steward_state FROM claims WHERE id = $1`, [id.arrived]));
    expect(node).toMatchObject({ created_by: "gate", steward_state: "deferred" });
    expect(node!.text).toMatch(/^The reserve covers the liability/);
    expect(await atCompany(() => rawQuery(`SELECT 1 FROM claims WHERE text LIKE 'The counterparty is Northwind%'`))).toEqual([]);

    // The edge to the public node and the argument came with it, the argument grouping the one premise that arrived.
    const edges = await atCompany(() => rawQuery<{ id: string; child: string }>(`SELECT id, child_claim_id AS child FROM claim_relationships WHERE parent_claim_id = $1`, [id.arrived]));
    expect(edges.map((e) => e.child)).toEqual([id.publicPremise]);
    const [argument] = await atCompany(() => rawQuery<{ id: string; name: string; content: string }>(`SELECT id, name, content FROM arguments WHERE claim_id = $1`, [id.arrived]));
    expect(argument).toMatchObject({ name: "From the rule", content: "The rule requires full cover, and the ledger shows it." });
    const premises = await atCompany(() => rawQuery<{ relationship_id: string }>(`SELECT relationship_id FROM argument_subclaims WHERE argument_id = $1`, [argument!.id]));
    expect(premises.map((p) => p.relationship_id)).toEqual([edges[0]!.id]);
  });

  it("brings finance's judgment as finance's: listed on the node at company, and never in force there", async () => {
    expect(await atCompany(() => rawQuery(`SELECT 1 FROM assessments_in_force WHERE claim_id = $1`, [id.arrived]))).toEqual([]);
    const read = (await atCompany(() => arrivedOn(id.arrived!)))!;
    expect(read.came_through_a_gate_from).toBe("a label this one does not read");
    const [judgment, evaluation] = read.judgments_from_there as any[];
    expect(judgment).toMatchObject({ kind: "assessment", verdict: { status: "supported", credence: 0.85 }, summary: "Supported, on the ledger." });
    expect(judgment.reasoning).toBe("The ledger shows [redacted: commercial figures].\n\nThat exceeds the liability.");
    expect(evaluation).toMatchObject({ kind: "argument_evaluation", verdict: { verdict: "likely", decisive: false } });
    expect(JSON.stringify(read)).not.toContain(SECRET);
  });

  it("puts a new node to company's Curator beside the node company already holds that it may state", async () => {
    const requests = await everyRow<{ anchor: string; other: string; label: string }>(
      `SELECT anchor_claim_id AS anchor, other_claim_id AS other, sensitivity_label AS label FROM curation_requests WHERE anchor_claim_id = $1`,
      [id.arrived]
    );
    expect(requests).toEqual([{ anchor: id.arrived, other: id.companyOwn, label: COMPANY }]);
  });

  it("offered again once finance's judgment changes, updates what arrived and keeps the earlier judgment as replaced", async () => {
    await assess(id.reserve!, "Supported, on the audited ledger.", "The audit confirms the balance.");
    const again = (await offer())!;
    expect(again.item_id).not.toBe(id.item);
    const page = await redactor(again.item_id, "get_page_to_redact");
    const held = page.parts.find((p: any) => p.text.includes("Northwind")).part as number;
    expect((await redactor(again.item_id, "hold_part", { part: held, reason: "confidentiality", note: "Names a counterparty." })).success).toBe(true);
    expect((await redactor(again.item_id, "finish_redaction", { least_sure: [] })).success).toBe(true);
    // Still one node at company: the same row, updated.
    expect(await everyRow(`SELECT 1 FROM gate_arrivals WHERE sensitivity_label = $1 AND row_table = 'claims'`, [COMPANY])).toHaveLength(1);
    const judgments = await everyRow<{ summary: string; replaced: boolean }>(
      `SELECT summary, replaced_at IS NOT NULL AS replaced FROM arrived_judgments WHERE claim_id = $1 AND argument_id IS NULL ORDER BY arrived_at`,
      [id.arrived]
    );
    expect(judgments).toEqual([
      { summary: "Supported, on the ledger.", replaced: true },
      { summary: "Supported, on the audited ledger.", replaced: false },
    ]);
  });
});
