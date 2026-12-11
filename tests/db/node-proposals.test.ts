/**
 * propose_node against a real database (#1387, #1384): an agent gets the
 * node its work needs through the Matcher, minting it only where the
 * Matcher finds it new. The Matcher is the only thing faked: what it
 * decides is the test's input, and what it was asked is checked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => ({
  decision: null as null | Record<string, unknown>,
  calls: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../src/llm/agents/matcher.js", () => ({
  matchClaim: vi.fn(async (input: Record<string, unknown>) => {
    fake.calls.push(input);
    return {
      outcome: "new",
      is_match: false,
      matched_claim_id: null,
      new_canonical_form: null,
      kind: null,
      instance_stance: "affirms",
      alternative_matches: [],
      curator_review: null,
      confidence: 0.9,
      reasoning: "fake",
      ...fake.decision,
    };
  }),
}));
vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embeddings in tests");
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { executeNodeProposalTool } from "../../src/llm/tools/node-proposal-tools.js";
import { seedClaim } from "./helpers.js";

const run = async (input: Record<string, unknown>, ctx: Parameters<typeof executeNodeProposalTool>[2]) =>
  JSON.parse((await executeNodeProposalTool("propose_node", input, ctx))!) as Record<string, unknown>;

const count = async () => (await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM claims`))[0]!.n;

beforeEach(() => {
  fake.decision = null;
  fake.calls = [];
});

describe("propose_node", () => {
  it("mints a node the Matcher finds new, under its canonical wording, and names it", async () => {
    const artifact = await seedClaim("model");
    fake.decision = { new_canonical_form: "Neural networks represent features as directions.", direction_note: "Stated affirmatively." };
    const seen: string[] = [];
    const out = await run(
      { text: "features are linear directions", importance: 0.6, contestation: 0.4, seed_credence: 0.7, seed_note: "Widely relied on." },
      { role: "artifact_steward", claimId: artifact, onNode: (id) => seen.push(id) }
    );
    expect(out).toMatchObject({ success: true, outcome: "created", kind: "claim", reworded: true });
    const [row] = await rawQuery<Record<string, unknown>>(
      `SELECT text, kind, created_by, importance, contestation, seed_credence, seed_note, seed_source_claim_id,
              canonical_direction_note, steward_state FROM claims WHERE id = $1`,
      [out.node_id]
    );
    expect(row).toMatchObject({
      text: "Neural networks represent features as directions.",
      kind: "claim",
      created_by: "artifact_steward",
      seed_note: "Widely relied on.",
      seed_source_claim_id: artifact,
      canonical_direction_note: "Stated affirmatively.",
    });
    expect(Number(row!.importance)).toBeCloseTo(0.6);
    expect(row!.steward_state).not.toBe("deferred");
    expect(seen).toEqual([out.node_id]);
    // The Matcher was asked, with the caller's own node left out of the search.
    expect(fake.calls[0]).toMatchObject({ extractedText: "features are linear directions", kind: "claim", excludeClaimId: artifact });
  });

  it("names the node the graph holds and makes nothing, saying when it is held as the denial", async () => {
    const held = await seedClaim("held");
    fake.decision = { outcome: "match", is_match: true, matched_claim_id: held, instance_stance: "denies" };
    const before = await count();
    const out = await run({ text: "not the held claim" }, { role: "researcher" });
    expect(out).toMatchObject({ success: true, outcome: "match", node_id: held, instance_stance: "denies" });
    expect(String(out.message)).toMatch(/denial/);
    expect(await count()).toBe(before);
  });

  it("makes nothing when the Matcher is undecided, or judges it another kind", async () => {
    const before = await count();
    fake.decision = { outcome: "undecided" };
    expect(await run({ text: "something" }, { role: "curator" })).toMatchObject({ success: false, outcome: "undecided" });
    fake.decision = { kind: "quantity" };
    const other = await run({ text: "how many" }, { role: "curator" });
    expect(other).toMatchObject({ success: false, kind_for_new_node: "quantity" });
    expect(await count()).toBe(before);
  });

  it("mints a quantity with its definition, and refuses one without", async () => {
    expect(await run({ text: "A rate", kind: "quantity" }, { role: "claim_steward" })).toMatchObject({ success: false });
    expect(fake.calls).toHaveLength(0);
    const out = await run(
      {
        text: "Share of adults who smoke daily",
        kind: "quantity",
        definition: { measures: "adults who smoke daily", unit: { kind: "proportion" } },
      },
      { role: "claim_steward" }
    );
    expect(out).toMatchObject({ success: true, outcome: "created", kind: "quantity" });
    const defs = await rawQuery(`SELECT measures FROM quantity_definitions WHERE claim_id = $1`, [out.node_id]);
    expect(defs).toEqual([{ measures: "adults who smoke daily" }]);
  });

  it("takes a seed only from a caller with a node of its own", async () => {
    const out = await run({ text: "a claim", seed_credence: 0.5 }, { role: "researcher" });
    expect(out).toMatchObject({ success: false });
    expect(fake.calls).toHaveLength(0);
  });

  it("mints for any agent that carries it, recorded as that agent's", async () => {
    for (const role of ["redactor", "audit", "consistency_checker", "contribution_reviewer", "dispute_arbitrator"] as const) {
      fake.decision = { new_canonical_form: `A node the ${role} needed.` };
      const out = await run({ text: `a node for ${role}` }, { role });
      expect(out, role).toMatchObject({ success: true, outcome: "created" });
      const [row] = await rawQuery<{ created_by: string }>(`SELECT created_by FROM claims WHERE id = $1`, [out.node_id]);
      expect(row!.created_by).toBe(role);
    }
  });

  it("leaves a node below the decomposition threshold a deferred stub", async () => {
    const out = await run({ text: "a settled textbook fact", importance: 0.05 }, { role: "question_steward" });
    expect(out).toMatchObject({ success: true, outcome: "created" });
    const [row] = await rawQuery<{ steward_state: string }>(`SELECT steward_state FROM claims WHERE id = $1`, [out.node_id]);
    expect(row!.steward_state).toBe("deferred");
  });
});
