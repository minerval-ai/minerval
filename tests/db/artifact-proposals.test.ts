/**
 * Proposing an artifact (constitution §II.6, Part VII) against a real
 * database. An artifact is a node, and enters the graph as every node from
 * outside does: proposed as a contribution, admitted by the Contribution
 * Reviewer, matched by the Matcher, and only then minted. Its specification
 * may be a single sentence. A mandate's Grantmaker proposes one in its plan
 * as it proposes a claim. The Matcher is the only thing faked: what it
 * decides is the test's input, and what it was asked is checked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => ({
  matchTo: null as string | null,
  canonical: null as string | null,
  calls: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../src/llm/agents/matcher.js", () => ({
  matchClaim: vi.fn(async (input: Record<string, unknown>) => {
    fake.calls.push(input);
    return fake.matchTo
      ? { outcome: "match", is_match: true, matched_claim_id: fake.matchTo, instance_stance: "affirms", alternative_matches: [] }
      : {
          outcome: "new",
          is_match: false,
          matched_claim_id: null,
          new_canonical_form: fake.canonical,
          kind: null,
          instance_stance: "affirms",
          alternative_matches: [],
          curator_review: null,
        };
  }),
}));
vi.mock("../../src/llm/agents/domain-prior.js", () => ({
  inferDomainPrior: vi.fn(async () => []),
}));
vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embeddings in tests");
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { materializePlanItems, type PlanItemLedger } from "../../src/services/action-service.js";
import { mintArtifact } from "../../src/services/artifact-mint.js";
import { getListSpec } from "../../src/services/artifact-service.js";
import { applyAcceptanceEffects } from "../../src/services/contribution-acceptance.js";
import { submitGrantContribution } from "../../src/services/contribution-service.js";
import { normalizePlanItems, validatePlanItems, type PlanItem } from "../../src/services/grant-service.js";
import { createArtifactProposal } from "../../src/services/intake-service.js";
import { getCaseDetail } from "../../src/services/safety-case-service.js";
import { keywordClaimSearch, searchArtifacts } from "../../src/services/search-service.js";
import { creditOwls, OWL, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

const LIST_WORDS = "Every randomized trial of rent control that reports effects on housing supply.";
const WHY = "The mandate's question turns on which trials exist, and the graph holds no list of them.";

async function accept(contributionId: string): Promise<void> {
  const effects = await applyAcceptanceEffects(contributionId, {});
  expect(effects.ok).toBe(true);
  await rawQuery(`INSERT INTO contribution_reviews (contribution_id, decision, reasoning, confidence) VALUES ($1, 'accept', 'db test', 0.9)`, [
    contributionId,
  ]);
  await rawQuery(`UPDATE contributions SET review_status = 'accepted' WHERE id = $1`, [contributionId]);
}

beforeEach(() => {
  fake.matchTo = null;
  fake.canonical = null;
  fake.calls = [];
});

describe("an artifact proposed from outside", () => {
  it("is a pending contribution until review admits it, and nothing enters the graph before", async () => {
    const who = await seedUser("artifact-proposer");
    const before = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM claims WHERE kind = 'artifact'`);
    const c = await createArtifactProposal({ specification: LIST_WORDS, proposed: { subtype: "list" }, contributorId: who });
    expect(c).toMatchObject({
      contributionType: "propose_artifact",
      claimId: null,
      proposedCanonicalForm: LIST_WORDS,
      proposedArtifact: { subtype: "list" },
      reviewStatus: "pending",
    });
    const after = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM claims WHERE kind = 'artifact'`);
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it("is matched against artifacts of its kind and minted from its words when the graph holds none", async () => {
    const who = await seedUser("artifact-proposer");
    const c = await createArtifactProposal({
      specification: LIST_WORDS,
      proposed: { subtype: "list" },
      contributorId: who,
      assessOnAccept: false,
    });
    fake.canonical = "Randomized trials of rent control and housing supply";
    await accept(c.id);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ kind: "artifact", proposedCanonical: LIST_WORDS, artifact: { subtype: "list", parts: [] } });
    const [row] = await rawQuery<{ claim_id: string }>(`SELECT claim_id FROM contributions WHERE id = $1`, [c.id]);
    const [node] = await rawQuery<{ kind: string; text: string; created_by: string }>(
      `SELECT kind, text, created_by FROM claims WHERE id = $1`,
      [row!.claim_id]
    );
    expect(node).toEqual({ kind: "artifact", text: "Randomized trials of rent control and housing supply", created_by: "user" });
    // Its words alone: the parts are its Steward's to write.
    expect(await getListSpec(row!.claim_id)).toMatchObject({ subtype: "list", statement: LIST_WORDS, purpose: null, inclusion: null });
  });

  it("lands on the artifact the graph already holds when the Matcher finds the same specification", async () => {
    const { id: held } = await mintArtifact({
      title: "Trials of rent control",
      statement: "The randomized trials of rent control that measure housing supply.",
      proposed: { subtype: "list" },
      createdBy: "dbtest",
      pipelineEpoch: "dbtest",
    });
    const who = await seedUser("artifact-proposer");
    const c = await createArtifactProposal({ specification: LIST_WORDS, proposed: { subtype: "list" }, contributorId: who, assessOnAccept: false });
    const count = async () => (await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM claims WHERE kind = 'artifact'`))[0]!.n;
    const before = await count();
    fake.matchTo = held;
    await accept(c.id);
    expect(await count()).toBe(before);
    const [row] = await rawQuery<{ claim_id: string }>(`SELECT claim_id FROM contributions WHERE id = $1`, [c.id]);
    expect(row!.claim_id).toBe(held);
  });

  it("carries the parts a proposer gave, and places a safety case's conclusion when it names one", async () => {
    const conclusion = await seedClaim(`Model M-4 does not sandbag capability evaluations in internal use ${Math.random()}.`);
    const who = await seedUser("artifact-proposer");
    const words = "That M-4 does not sandbag its capability evaluations in internal use, to the developer's policy.";
    const c = await createArtifactProposal({
      specification: words,
      proposed: { subtype: "safety_case", parts: { conclusion_claim_id: conclusion } },
      contributorId: who,
      assessOnAccept: false,
    });
    fake.canonical = "Safety case: M-4 does not sandbag evaluations in internal use";
    await accept(c.id);
    expect(fake.calls[0]).toMatchObject({ kind: "artifact", artifact: { subtype: "safety_case" } });
    expect((fake.calls[0]!.artifact as { parts: string[] }).parts[0]).toMatch(/^Argues that: .*Model M-4/);
    const [row] = await rawQuery<{ claim_id: string }>(`SELECT claim_id FROM contributions WHERE id = $1`, [c.id]);
    const detail = await getCaseDetail(row!.claim_id);
    expect(detail.spec).toMatchObject({ statement: words, conclusion_claim_id: conclusion, system: null, framework: null });
    expect(detail.elements).toHaveLength(1);
    expect(detail.conclusion).toMatchObject({ id: conclusion });
  });

  it("is never matched against a claim, and a claim is never matched against it", async () => {
    const term = `zqx${Math.random().toString(36).slice(2, 8)}`;
    const { id: artifact } = await mintArtifact({
      title: `Trials of ${term}`,
      statement: `Every trial of ${term}.`,
      proposed: { subtype: "list" },
      createdBy: "dbtest",
      pipelineEpoch: "dbtest",
    });
    const claim = await seedClaim(`Trials of ${term} raise supply.`);
    const forArtifacts = await searchArtifacts({ subtype: "list", keywords: term });
    expect(forArtifacts.map((r) => r.id)).toEqual([artifact]);
    expect(forArtifacts[0]!.statement).toBe(`Every trial of ${term}.`);
    expect(await searchArtifacts({ subtype: "safety_case", keywords: term })).toEqual([]);
    const forClaims = await keywordClaimSearch(term, { excludeArtifacts: true });
    expect(forClaims.map((r) => r.id)).toEqual([claim]);
  });
});

describe("an artifact a mandate proposes", () => {
  it("is a plan item like any proposal: filed once live, and bound by its ref when accepted", async () => {
    const items: PlanItem[] = [
      { action: "propose", kind: "artifact", artifact_subtype: "list", text: LIST_WORDS, ref: "trials", rationale: WHY },
      { action: "assess", claim_ref: "trials", rationale: "Its first pass." },
    ];
    expect(validatePlanItems(items)).toBeNull();
    const funder = await seedUser("artifact-funder");
    await creditOwls(funder, 1000 * OWL);
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 500 * OWL, grantStatus: "active" });
    await rawQuery(`UPDATE grants SET plan = $2::jsonb, mandate = '{"title":"t"}'::jsonb WHERE id = $1`, [
      grantId,
      JSON.stringify({ strategy: "s", items: normalizePlanItems(items) }),
    ]);
    await materializePlanItems(grantId);
    const filed = await rawQuery<{ id: string; contribution_type: string; proposed_canonical_form: string; proposed_artifact: unknown }>(
      `SELECT id, contribution_type, proposed_canonical_form, proposed_artifact FROM contributions WHERE grant_id = $1`,
      [grantId]
    );
    expect(filed).toEqual([
      { id: expect.any(String), contribution_type: "propose_artifact", proposed_canonical_form: LIST_WORDS, proposed_artifact: { subtype: "list" } },
    ]);
    fake.canonical = "Randomized trials of rent control";
    await accept(filed[0]!.id);
    await materializePlanItems(grantId);
    const [g] = await rawQuery<{ plan: { items: Array<{ claim_id?: string; ledger?: PlanItemLedger }> } }>(
      `SELECT plan FROM grants WHERE id = $1`,
      [grantId]
    );
    const node = g!.plan.items[0]!.claim_id!;
    expect(g!.plan.items[0]!.ledger!.status).toBe("done");
    expect(g!.plan.items[1]!.claim_id).toBe(node);
    const [row] = await rawQuery<{ kind: string }>(`SELECT kind FROM claims WHERE id = $1`, [node]);
    expect(row!.kind).toBe("artifact");
  });

  it("needs the artifact's kind, and parts in that kind's shape", async () => {
    expect(validatePlanItems([{ action: "propose", kind: "artifact", text: LIST_WORDS, rationale: WHY }])).toMatch(/artifact_subtype/);
    expect(
      validatePlanItems([
        { action: "propose", kind: "artifact", artifact_subtype: "list", artifact_parts: { purpose: "only this" }, text: LIST_WORDS, rationale: WHY },
      ])
    ).toMatch(/inclusion/);
    expect(
      validatePlanItems([{ action: "propose", kind: "claim", artifact_subtype: "list", text: "A claim.", rationale: WHY }])
    ).toMatch(/belong to a propose item for an artifact/);
  });

  it("goes through the mandate's own door with its kind", async () => {
    const funder = await seedUser("artifact-funder");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 500 * OWL, grantStatus: "active" });
    const refused = await submitGrantContribution({
      grantId,
      input: { contribution_type: "propose_artifact", proposed_text: LIST_WORDS, content: WHY },
    });
    expect(refused.success).toBe(false);
    expect(refused.message).toMatch(/artifact_subtype/);
    const filed = await submitGrantContribution({
      grantId,
      input: { contribution_type: "propose_artifact", proposed_text: LIST_WORDS, content: WHY, artifact_subtype: "list" },
    });
    expect(filed.success).toBe(true);
  });
});
