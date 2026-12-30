/**
 * The Consistency Checker's mechanism (#330) against real Postgres: the
 * flag write path and its folding, the flag's expected gain entering the
 * formula valuation, partitions and what makes one due, the partition
 * listing a sweep reads, the ledger rows a sweep runs on and their two
 * variants, and the precision read.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll } from "vitest";

// Read by loadConfig on first use, which is after this line.
process.env.CONSISTENCY_SWEEPS_ENABLED = "true";
process.env.CONSISTENCY_MIN_TAG_CLAIMS = "3";

import { rawQuery } from "../../src/db/client.js";
import { seedClaim as seedPendingClaim, seedGrantWithJob, seedUser } from "./helpers.js";
import {
  answeredFlagsInScope,
  consistencyPrecision,
  duePartitions,
  finishSweep,
  flagInconsistency,
  listPartitions,
  openFlagsInScope,
  partitionClaims,
  startSweep,
  sweepYieldByVariant,
} from "../../src/services/consistency-service.js";
import {
  materializePlanItems,
  reconcileActions,
  ASSESS_GROUP,
  priceConsistencySweep,
} from "../../src/services/action-service.js";
import { estimateConsistencyNodeCostMicroUsd } from "../../src/services/cost-estimate-service.js";
import { fundGrantSelfActions } from "../../src/services/allocation-service.js";
import { commissionAction } from "../../src/services/commission-service.js";
import { resetAllocationPolicyCache } from "../../src/services/allocation-policy-service.js";

async function seedClaim(label: string, importance = 0.5): Promise<string> {
  const id = await seedPendingClaim(label);
  await rawQuery(`UPDATE claims SET steward_state = 'done', importance = $2 WHERE id = $1`, [id, importance]);
  return id;
}

async function assess(
  claimId: string,
  input: { status: string; credence?: number | null; when?: Date; marginalYield?: number | null }
): Promise<string> {
  const id = randomUUID();
  await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1`, [claimId]);
  await rawQuery(
    `INSERT INTO assessments
       (id, claim_id, status, confidence, claim_credence, reasoning_trace, is_current,
        assessed_at, marginal_yield)
     VALUES ($1, $2, $3, 0.8, $4, 'trace', true, $5, $6)`,
    [id, claimId, input.status, input.credence ?? null, input.when ?? new Date(), input.marginalYield ?? null]
  );
  return id;
}

async function seedTag(slug: string): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO tags (slug, name) VALUES ($1, $1) RETURNING id`,
    [`${slug}-${randomUUID().slice(0, 8)}`]
  );
  return row!.id;
}

async function tag(tagId: string, claimIds: string[]): Promise<void> {
  for (const id of claimIds) {
    await rawQuery(
      `INSERT INTO taggings (tag_id, subject_kind, subject_id, source) VALUES ($1, 'claim', $2, 'dbtest')`,
      [tagId, id]
    );
  }
}

/** What a pass does to its inbox when it finishes: each message it was shown answered and read, and its row done. */
async function passReads(claimId: string, outcome: "changed" | "no_change" | "disagree", note: string, before = new Date()): Promise<void> {
  await rawQuery(
    `UPDATE node_messages SET outcome = $2, outcome_note = $3, answered_at = now(), read_at = now()
      WHERE node_id = $1 AND read_at IS NULL AND created_at <= $4`,
    [claimId, outcome, note, before]
  );
  await rawQuery(`UPDATE actions SET status = 'done' WHERE exclusion_group = $1`, [ASSESS_GROUP(claimId)]);
}

describe("consistency flags (#330)", () => {
  it("enqueues the primary's Steward with the tension, opens its assess group, and snapshots the assessment", async () => {
    const a = await seedClaim("primary");
    const b = await seedClaim("neighbor");
    const assessmentId = await assess(a, { status: "supported", credence: 0.8 });
    await assess(b, { status: "contradicted", credence: 0.1 });

    const res = await flagInconsistency({
      sweepId: null,
      kind: "overlooked_evidence",
      primaryClaimId: a,
      claimIds: [b],
      rationale: "The primary's reasoning never weighs the neighbor, which undercuts its key premise.",
      expectedGain: 0.7,
    });
    expect(res.ok && !res.duplicate).toBe(true);

    const [claim] = await rawQuery<{ steward_state: string; steward_trigger: string }>(
      `SELECT steward_state, steward_trigger FROM claims WHERE id = $1`,
      [a]
    );
    expect(claim!.steward_state).toBe("pending");
    expect(claim!.steward_trigger).toBe("consistency_flag");
    const [message] = await rawQuery<{ body: string; sender_kind: string }>(
      `SELECT body, sender_kind FROM node_messages WHERE node_id = $1 AND trigger = 'consistency_flag'`,
      [a]
    );
    expect(message!.sender_kind).toBe("consistency_checker");
    expect(message!.body).toContain(b);
    expect(message!.body).toContain("contradicted");

    const [flag] = await rawQuery<{
      claim_ids: string[]; action_id: string | null; expected_gain: number;
      status_at_flag: string; assessment_id_at_flag: string;
    }>(`SELECT claim_ids, action_id, expected_gain, status_at_flag, assessment_id_at_flag
          FROM consistency_flags WHERE primary_claim_id = $1`, [a]);
    expect(flag!.claim_ids).toEqual([a, b]);
    expect(flag!.expected_gain).toBeCloseTo(0.7);
    expect(flag!.status_at_flag).toBe("supported");
    expect(flag!.assessment_id_at_flag).toBe(assessmentId);
    const [action] = await rawQuery<{ exclusion_group: string; kind: string }>(
      `SELECT exclusion_group, kind FROM actions WHERE id = $1`,
      [flag!.action_id]
    );
    expect(action!.exclusion_group).toBe(ASSESS_GROUP(a));
    expect(action!.kind).toBe("reassess");
  });

  it("folds a second flag on a primary whose pass is still waiting", async () => {
    const a = await seedClaim("primary");
    const b = await seedClaim("neighbor");
    const c = await seedClaim("another");
    await assess(a, { status: "supported", credence: 0.8 });
    await assess(b, { status: "supported", credence: 0.8 });
    await assess(c, { status: "supported", credence: 0.8 });
    const input = {
      sweepId: null,
      kind: "reasoning_conflict",
      primaryClaimId: a,
      rationale: "These two assessments read the same study in incompatible ways.",
      expectedGain: 0.5,
    };
    const first = await flagInconsistency({ ...input, claimIds: [b] });
    const second = await flagInconsistency({ ...input, claimIds: [c] });
    expect(first.ok && !first.duplicate).toBe(true);
    expect(second.ok && second.duplicate).toBe(true);
    const rows = await rawQuery<{ repeats: number }>(
      `SELECT repeats FROM consistency_flags WHERE primary_claim_id = $1`,
      [a]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.repeats).toBe(1);
  });

  it("folds a repeat into the waiting flag: the larger gain, the union of claims", async () => {
    const a = await seedClaim("primary");
    const b = await seedClaim("b");
    const c = await seedClaim("c");
    for (const id of [a, b, c]) await assess(id, { status: "supported" });
    const base = { sweepId: null, kind: "reasoning_conflict", primaryClaimId: a, rationale: "These assessments read the same data incompatibly." };
    await flagInconsistency({ ...base, claimIds: [b], expectedGain: 0.3 });
    await flagInconsistency({ ...base, claimIds: [c], expectedGain: 0.7 });
    const [row] = await rawQuery<{ expected_gain: number; claim_ids: string[] }>(
      `SELECT expected_gain, claim_ids FROM consistency_flags WHERE primary_claim_id = $1`,
      [a]
    );
    expect(row!.expected_gain).toBeCloseTo(0.7);
    expect([...row!.claim_ids].sort()).toEqual([a, b, c].sort());
  });

  it("takes a new flag after its pass lands as a new flag, not a repeat of the spent one", async () => {
    const a = await seedClaim("flagged", 0.8);
    const b = await seedClaim("neighbor");
    await assess(a, { status: "supported", marginalYield: 0.1 });
    await assess(b, { status: "supported" });
    await flagInconsistency({
      sweepId: null, kind: "overlooked_evidence", primaryClaimId: a, claimIds: [b],
      rationale: "The flagged claim never weighs the neighbor's evidence.", expectedGain: 0.9,
    });
    // The pass lands: a new assessment, the row done.
    await assess(a, { status: "inconclusive", marginalYield: 0.1 });
    await passReads(a, "changed", "Weighed the neighbor's evidence.");
    const again = await flagInconsistency({
      sweepId: null, kind: "stale_premise", primaryClaimId: a, claimIds: [b],
      rationale: "Its new verdict still rests on the neighbor's old reading.", expectedGain: 0.5,
    });
    expect(again.ok && !again.duplicate).toBe(true);
  });

  it("takes a flag as answered once a pass has read it, though the assessment did not change and the row is open again", async () => {
    const a = await seedClaim("flagged");
    const b = await seedClaim("neighbor");
    for (const id of [a, b]) await assess(id, { status: "supported", when: new Date(Date.now() - 60_000) });
    const input = {
      sweepId: null, kind: "reasoning_conflict", primaryClaimId: a, claimIds: [b],
      rationale: "These two assessments read the same trial in incompatible ways.", expectedGain: 0.5,
    };
    const first = await flagInconsistency(input);
    if (!first.ok) throw new Error(first.problem);
    const scope = { claimIds: [a, b] };
    expect((await openFlagsInScope(scope)).map((f) => f.flag_id)).toEqual([first.flag_id]);
    expect(await answeredFlagsInScope(scope)).toEqual([]);

    await passReads(a, "no_change", "The two read different endpoints, and the reasoning says so.");
    // Later work reopens the node's one ledger row.
    await rawQuery(`UPDATE actions SET status = 'open' WHERE exclusion_group = $1`, [ASSESS_GROUP(a)]);
    expect(await openFlagsInScope(scope)).toEqual([]);
    expect((await partitionClaims(scope)).claims.find((c) => c.claim_id === a)!.flag_open).toBe(false);
    const [answered] = await answeredFlagsInScope(scope);
    expect(answered).toMatchObject({ flag_id: first.flag_id, claim_ids: [a, b], rationale: input.rationale });
    expect(answered!.answers).toMatchObject([{ outcome: "no_change", note: "The two read different endpoints, and the reasoning says so." }]);
    // It is the primary's answer: the neighbor alone has none.
    expect(await answeredFlagsInScope({ claimIds: [b] })).toEqual([]);

    // The answer stands until something it was about is judged again.
    await assess(b, { status: "doubtful" });
    expect(await answeredFlagsInScope(scope)).toEqual([]);

    const again = await flagInconsistency(input);
    expect(again.ok && !again.duplicate).toBe(true);
  });

  it("keeps a flag open that arrived while a pass was running, though that pass replaced the assessment (#1224)", async () => {
    const a = await seedClaim("flagged");
    const b = await seedClaim("neighbor");
    for (const id of [a, b]) await assess(id, { status: "supported" });
    const passBegan = new Date();
    const res = await flagInconsistency({
      sweepId: null, kind: "stale_premise", primaryClaimId: a, claimIds: [b],
      rationale: "The primary still rests on the neighbor's old reading.", expectedGain: 0.5,
    });
    if (!res.ok) throw new Error(res.problem);
    // The pass, shown nothing of the flag, records its judgment and ends.
    await assess(a, { status: "inconclusive" });
    await passReads(a, "changed", "Reassessed.", passBegan);
    expect((await openFlagsInScope({ claimIds: [a] })).map((f) => f.flag_id)).toEqual([res.flag_id]);
    expect((await partitionClaims({ claimIds: [a] })).claims[0]!.flag_open).toBe(true);
  });

  it("refuses what it cannot act on: no other claim, an unassessed primary, an unknown kind", async () => {
    const a = await seedClaim("primary");
    const b = await seedClaim("neighbor");
    const base = { sweepId: null, kind: "other", rationale: "A long enough rationale to pass the check.", expectedGain: 0.5 };
    expect(await flagInconsistency({ ...base, primaryClaimId: a, claimIds: [b] })).toMatchObject({ ok: false, code: "UNASSESSED" });
    await assess(a, { status: "supported" });
    expect(await flagInconsistency({ ...base, primaryClaimId: a, claimIds: [] })).toMatchObject({ ok: false, code: "CLAIMS" });
    expect(await flagInconsistency({ ...base, kind: "vibes", primaryClaimId: a, claimIds: [b] })).toMatchObject({ ok: false, code: "KIND" });
  });

  it("puts the flag in front of the General mandate's officers, with the Checker's expected gain", async () => {
    // Earlier files may leave a platform General active (curation-and-audit
    // does), and the oldest active one is the General; retire them so this
    // test's mandate is the one the flag reaches, whatever the file order.
    await rawQuery(
      `UPDATE grants SET status = 'completed'
        WHERE is_platform = true OR policy IN ('general', 'governance')`
    );
    resetAllocationPolicyCache();
    const funder = await seedUser("general");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 10_000_000, policy: "general" });
    await rawQuery(`UPDATE grants SET is_platform = true, status = 'active' WHERE id = $1`, [grantId]);
    resetAllocationPolicyCache();
    const a = await seedClaim("flagged", 0.8);
    const b = await seedClaim("neighbor");
    await assess(a, { status: "supported", credence: 0.8, marginalYield: 0.1 });
    await assess(b, { status: "supported" });
    await flagInconsistency({
      sweepId: null,
      kind: "overlooked_evidence",
      primaryClaimId: a,
      claimIds: [b],
      rationale: "The flagged claim's reasoning never weighs the neighbor's evidence.",
      expectedGain: 0.6,
    });
    const items = await rawQuery<{ source: string; detail: { expected_gain?: number; action_id?: string } }>(
      `SELECT source, detail FROM mandate_inbox WHERE grant_id = $1 AND target_node_id = $2`,
      [grantId, a]
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.source).toBe("the Consistency Checker");
    expect(items[0]!.detail.expected_gain).toBeCloseTo(0.6);
    // Nothing is funded by the flag itself.
    const [paid] = await rawQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM action_allocations WHERE exclusion_group = $1 AND released_at IS NULL`,
      [ASSESS_GROUP(a)]
    );
    expect(paid!.n).toBe(0);
    await rawQuery(`UPDATE grants SET is_platform = false WHERE id = $1`, [grantId]);
    resetAllocationPolicyCache();
  });
});

describe("partitions and sweeps (#330)", () => {
  let tagA: string;
  let tagSmall: string;
  let claimsA: string[];

  beforeAll(async () => {
    tagA = await seedTag("sweepable");
    tagSmall = await seedTag("too-small");
    claimsA = [await seedClaim("a1", 0.9), await seedClaim("a2", 0.5), await seedClaim("a3", 0.2)];
    for (const id of claimsA) await assess(id, { status: "supported", when: new Date(Date.now() - 3_600_000) });
    await tag(tagA, claimsA);
    const small = await seedClaim("s1");
    await assess(small, { status: "supported" });
    await tag(tagSmall, [small]);
  });

  it("makes a tag a partition only at the claim threshold; the rest fall in the residual bucket", async () => {
    const partitions = await listPartitions(3);
    expect(partitions.find((p) => p.tag_id === tagA)?.claims).toBe(3);
    expect(partitions.some((p) => p.tag_id === tagSmall)).toBe(false);
    expect(partitions.some((p) => p.partition === "residual")).toBe(true);
  });

  it("is due until swept, then again once something in it changed and the re-sweep interval passed", async () => {
    const isDue = async () => (await duePartitions(3)).some((p) => p.tagId === tagA);
    expect(await isDue()).toBe(true);
    const sweepId = await startSweep({ partition: "tag", tagId: tagA, label: "a" });
    // A running sweep blocks a second one.
    expect(await isDue()).toBe(false);
    await finishSweep({ sweepId, status: "done", claimsInScope: 3, flagsRaised: 0, note: "read all three" });
    expect(await isDue()).toBe(false);
    await assess(claimsA[2]!, { status: "inconclusive", when: new Date(Date.now() + 1_000) });
    // Changed, but swept moments ago: not yet.
    expect(await isDue()).toBe(false);
    await rawQuery(`UPDATE consistency_sweeps SET started_at = now() - interval '25 hours' WHERE id = $1`, [sweepId]);
    await rawQuery(`UPDATE assessments SET assessed_at = now() WHERE claim_id = $1 AND is_current`, [claimsA[2]]);
    expect(await isDue()).toBe(true);
  });

  it("lists a partition's claims re-assessed since the last sweep first, then by importance", async () => {
    const since = new Date(Date.now() - 60_000);
    const { total, claims } = await partitionClaims({ tagId: tagA }, { since });
    expect(total).toBe(3);
    // a3 was re-assessed after `since`; a1 and a2 follow by importance.
    expect(claims.map((c) => c.claim_id)).toEqual([claimsA[2], claimsA[0], claimsA[1]]);
    expect(claims[0]!.changed).toBe(true);
    expect(claims[1]!.changed).toBe(false);
  });

  it("opens a standard and a strong row per due partition and funds one of them from the General mandate", async () => {
    resetAllocationPolicyCache();
    await rawQuery(`UPDATE grants SET status = 'completed' WHERE is_platform = true`);
    const funder = await seedUser("platform");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000, policy: "general" });
    await rawQuery(`UPDATE grants SET is_platform = true WHERE id = $1`, [grantId]);

    await reconcileActions();
    const open = await rawQuery<{ id: string; exclusion_group: string }>(
      `SELECT id, exclusion_group FROM actions WHERE kind = 'consistency_sweep' AND status = 'open'`
    );
    // Two variants per due partition, an exclusive set (#756); no count.
    expect(open.length).toBeGreaterThan(0);
    expect(open.length % 2).toBe(0);

    // Each row is priced by its partition's assessed nodes (#756), and the
    // partition is the one the row was opened for: listed with the tag
    // threshold the deployment is set to, and as the row's own label reads
    // the graph. Where an earlier file has left a second label and judged
    // nodes at it, each label has its own rows, priced by what that label
    // reads (reconcileConsistencySweeps). This used to list the partitions
    // once, at a threshold of 3 and seeing every label, and compare every
    // row with that list: right only while one label existed and no
    // partition held more nodes than the price's floor, so it passed alone
    // and failed after any file that left judged nodes at another label.
    const { loadConfig } = await import("../../src/config.js");
    const { runAtLabel } = await import("../../src/llm/usage-context.js");
    const priced = await rawQuery<{ target_ref: string; variant: string; cost: string; label: string }>(
      `SELECT target_ref, variant, cost_est_micro_usd::text AS cost, sensitivity_label AS label
         FROM actions WHERE kind = 'consistency_sweep' AND status = 'open'`
    );
    const partitionsAt = new Map<string, Awaited<ReturnType<typeof listPartitions>>>();
    for (const row of priced) {
      if (!partitionsAt.has(row.label)) {
        partitionsAt.set(
          row.label,
          await runAtLabel(row.label, "a test's reading of one label's partitions", () =>
            listPartitions(loadConfig().consistencyMinTagClaims)
          )
        );
      }
      const p = partitionsAt.get(row.label)!.find((x) => (x.tag_id ?? "residual") === row.target_ref)!;
      expect(p).toBeDefined();
      expect(Number(row.cost)).toBe(
        (await priceConsistencySweep(row.variant as "standard" | "strong", p.assessed)).microUsd
      );
    }

    await fundGrantSelfActions();
    await fundGrantSelfActions();
    const funded = await rawQuery<{ n: number; groups: number; variants: string[] }>(
      `SELECT COUNT(*)::int AS n, COUNT(DISTINCT al.exclusion_group)::int AS groups,
              ARRAY_AGG(DISTINCT a.variant) AS variants
         FROM action_allocations al JOIN actions a ON a.id = al.action_id
        WHERE al.exclusion_group LIKE 'consistency:%' AND al.grant_id = $1`,
      [grantId]
    );
    // One variant bought per partition: at the default estimates and
    // expected gain, the standard one for partitions this small. The
    // General mandate here is at `public` and pays for the sweeps at
    // `public`: where an earlier file left a second label with rows of its
    // own, those are its own General mandate's to pay for, and it has none
    // (tests/db/word-from-below.test.ts).
    const atPublic = priced.filter((r) => r.label === "public").length;
    expect(atPublic).toBeGreaterThan(0);
    expect(funded[0]!.n).toBe(atPublic / 2);
    expect(funded[0]!.groups).toBe(atPublic / 2);
    expect(funded[0]!.variants).toEqual(["standard"]);
  });

  it("chooses a partition's variant from its own two prices, and reprices an open row when its partition grows", async () => {
    resetAllocationPolicyCache();
    await rawQuery(`UPDATE grants SET status = 'completed' WHERE is_platform = true`);
    await rawQuery(`DELETE FROM action_allocations WHERE exclusion_group LIKE 'consistency:%'`);
    await rawQuery(`UPDATE actions SET status = 'cancelled' WHERE kind = 'consistency_sweep'`);
    const funder = await seedUser("platform");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 500_000_000, policy: "general" });
    // A Grantmaker that judges the strong read worth ten times the cheap one
    // (an override): above the per-node price ratio (about 8), so it buys strong.
    await rawQuery(
      `UPDATE grants SET is_platform = true,
              allocation_policy = '{"consistency_strong_expected_gain": 10}'::jsonb
        WHERE id = $1`,
      [grantId]
    );
    resetAllocationPolicyCache();

    await reconcileActions();
    // The partitions at `public`, which this General mandate pays for.
    const groups = await rawQuery<{ exclusion_group: string }>(
      `SELECT DISTINCT exclusion_group FROM actions WHERE kind = 'consistency_sweep' AND status = 'open' AND sensitivity_label = 'public'`
    );
    expect(groups.length).toBeGreaterThan(0);
    // An open row whose stored price is stale takes the partition's price again.
    await rawQuery(
      `UPDATE actions SET cost_est_micro_usd = 1 WHERE kind = 'consistency_sweep' AND status = 'open'`
    );
    await reconcileActions();
    const stale = await rawQuery<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM actions
        WHERE kind = 'consistency_sweep' AND status = 'open' AND cost_est_micro_usd = 1`
    );
    expect(stale[0]!.n).toBe(0);

    await fundGrantSelfActions();
    const funded = await rawQuery<{ variant: string }>(
      `SELECT a.variant FROM action_allocations al JOIN actions a ON a.id = al.action_id
        WHERE al.exclusion_group LIKE 'consistency:%' AND al.grant_id = $1`,
      [grantId]
    );
    expect(funded.length).toBe(groups.length);
    expect(new Set(funded.map((f) => f.variant))).toEqual(new Set(["strong"]));
    await rawQuery(`UPDATE grants SET allocation_policy = NULL WHERE id = $1`, [grantId]);
    resetAllocationPolicyCache();
  });
});

describe("what each variant's sweeps cost and found (#756)", () => {
  it("records a funded sweep's variant and cost, and does not price the variant from them", async () => {
    const before = await estimateConsistencyNodeCostMicroUsd("standard");
    const p = { partition: "residual" as const, tagId: null, label: "residual" };
    for (let i = 0; i < 5; i++) {
      const id = await startSweep(p, "standard");
      // 40 nodes at 800 micro-USD a node.
      await finishSweep({ sweepId: id, status: "done", claimsInScope: 40, flagsRaised: 0, costMicroUsd: 32_000 });
    }
    const [row] = await rawQuery<{ variant: string; cost_micro_usd: string }>(
      `SELECT variant, cost_micro_usd::text FROM consistency_sweeps ORDER BY started_at DESC LIMIT 1`
    );
    expect(row).toEqual({ variant: "standard", cost_micro_usd: "32000" });
    expect(await estimateConsistencyNodeCostMicroUsd("standard")).toEqual(before);
    expect((await estimateConsistencyNodeCostMicroUsd("strong")).basis).toBe("model_price");
  });

  it("counts a variant's upheld flags per node read", async () => {
    const before = await sweepYieldByVariant(60);
    const p = { partition: "residual" as const, tagId: null, label: "residual" };
    const sweepId = await startSweep(p, "strong");
    const a = await seedClaim("primary");
    const b = await seedClaim("neighbor");
    await assess(a, { status: "supported", credence: 0.8 });
    await assess(b, { status: "supported" });
    await flagInconsistency({
      sweepId,
      kind: "stale_premise",
      primaryClaimId: a,
      claimIds: [b],
      rationale: "The primary rests on the neighbor's old verdict, which has since changed.",
      expectedGain: 0.8,
    });
    await finishSweep({ sweepId, status: "done", claimsInScope: 30, flagsRaised: 1 });
    // The Steward's pass moves the verdict: the flag is upheld.
    await assess(a, { status: "inconclusive", credence: 0.5 });
    const after = await sweepYieldByVariant(60);
    const strongBefore = before.find((y) => y.variant === "strong")!;
    const strongAfter = after.find((y) => y.variant === "strong")!;
    expect(strongAfter.sweeps - strongBefore.sweeps).toBe(1);
    expect(strongAfter.nodes - strongBefore.nodes).toBe(30);
    expect(strongAfter.upheld - strongBefore.upheld).toBe(1);
  });
});

describe("precision (#330)", () => {
  it("counts a flag as ran when a new assessment lands, and moved when it changes the verdict", async () => {
    const before = await consistencyPrecision();
    const a = await seedClaim("primary");
    const b = await seedClaim("neighbor");
    await assess(a, { status: "supported", credence: 0.8 });
    await assess(b, { status: "supported" });
    await flagInconsistency({
      sweepId: null,
      kind: "stale_premise",
      primaryClaimId: a,
      claimIds: [b],
      rationale: "The primary rests on the neighbor's old verdict, which has since changed.",
      expectedGain: 0.8,
    });
    await assess(a, { status: "inconclusive", credence: 0.5 });
    const after = await consistencyPrecision();
    expect(after.flagged - before.flagged).toBe(1);
    expect(after.ran - before.ran).toBe(1);
    expect(after.moved - before.moved).toBe(1);
  });
});

describe("a mandate's sweep plan items (#831)", () => {
  it("opens a partition's rows due or not, funds the named variant from the mandate's escrow, and reads done once a sweep finishes", async () => {
    // No platform lane in play: the mandate is the only funder.
    await rawQuery(`UPDATE grants SET status = 'completed' WHERE is_platform = true`);
    await rawQuery(`DELETE FROM action_allocations WHERE exclusion_group LIKE 'consistency:%'`);
    await rawQuery(`UPDATE actions SET status = 'cancelled' WHERE kind = 'consistency_sweep'`);
    resetAllocationPolicyCache();

    const tagId = await seedTag("mandate-region");
    const [{ slug }] = await rawQuery<{ slug: string }>(`SELECT slug FROM tags WHERE id = $1`, [tagId]);
    const smallId = await seedTag("mandate-small");
    const [{ slug: smallSlug }] = await rawQuery<{ slug: string }>(`SELECT slug FROM tags WHERE id = $1`, [smallId]);
    const claims = [await seedClaim("m1"), await seedClaim("m2"), await seedClaim("m3")];
    for (const id of claims) await assess(id, { status: "supported", when: new Date(Date.now() - 3_600_000) });
    await tag(tagId, claims);
    // Swept a moment ago with nothing changed since: not due on the platform lane.
    const prior = await startSweep({ partition: "tag", tagId, label: slug });
    await finishSweep({ sweepId: prior, status: "done", claimsInScope: 3, flagsRaised: 0 });
    expect((await duePartitions(3)).some((p) => p.tagId === tagId)).toBe(false);

    const funder = await seedUser("sweep-funder");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    await rawQuery(`UPDATE grants SET plan = $2::jsonb WHERE id = $1`, [
      grantId,
      JSON.stringify({
        strategy: "read the region for coherence",
        items: [
          { action: "sweep", partition: slug, variant: "strong", rationale: "a strong read of the region" },
          { action: "sweep", partition: smallSlug, rationale: "too small to be its own partition" },
          { action: "sweep", partition: "no-such-tag-anywhere", rationale: "a tag that does not exist" },
        ],
      }),
    ]);

    const outcomes = await materializePlanItems(grantId);
    expect(outcomes[0]!.ledger.status).toBe("open");
    expect(outcomes[0]!.ledger.exclusion_group).toBe(`consistency:${tagId}`);
    expect(outcomes[0]!.ledger.since).toBeTruthy();
    expect(outcomes[1]!.ledger.status).toBe("blocked");
    expect(outcomes[1]!.ledger.reason).toMatch(/residual/);
    expect(outcomes[2]!.ledger.status).toBe("blocked");
    expect(outcomes[2]!.ledger.reason).toMatch(/no topic tag/);

    // The platform lane's reconcile leaves the rows a live item names, though
    // the partition is not due.
    await reconcileActions();
    const rows = await rawQuery<{ variant: string; status: string }>(
      `SELECT variant, status FROM actions WHERE exclusion_group = $1 ORDER BY variant`,
      [`consistency:${tagId}`]
    );
    expect(rows).toEqual([
      { variant: "standard", status: "open" },
      { variant: "strong", status: "open" },
    ]);

    // Funded from the mandate's own escrow, at the variant it named, once.
    await fundGrantSelfActions();
    await fundGrantSelfActions();
    const funded = await rawQuery<{ variant: string; grant_id: string }>(
      `SELECT a.variant, al.grant_id FROM action_allocations al JOIN actions a ON a.id = al.action_id
        WHERE al.exclusion_group = $1 AND al.released_at IS NULL`,
      [`consistency:${tagId}`]
    );
    expect(funded).toEqual([{ variant: "strong", grant_id: grantId }]);

    // A sweep of the partition finishing after the item opened consumes it.
    const run = await startSweep({ partition: "tag", tagId, label: slug }, "strong");
    await finishSweep({ sweepId: run, status: "done", claimsInScope: 3, flagsRaised: 0 });
    const after = await materializePlanItems(grantId, [0]);
    expect(after[0]!.ledger.status).toBe("done");
  });

  it("pays for one variant of a partition's exclusive pair, whoever asks and however (#849)", async () => {
    await rawQuery(`UPDATE grants SET status = 'completed' WHERE is_platform = true`);
    await rawQuery(`DELETE FROM action_allocations WHERE exclusion_group LIKE 'consistency:%'`);
    await rawQuery(`UPDATE actions SET status = 'cancelled' WHERE kind = 'consistency_sweep'`);
    resetAllocationPolicyCache();
    const tagId = await seedTag("exclusive-region");
    const [{ slug }] = await rawQuery<{ slug: string }>(`SELECT slug FROM tags WHERE id = $1`, [tagId]);
    const claims = [await seedClaim("x1"), await seedClaim("x2"), await seedClaim("x3")];
    for (const id of claims) await assess(id, { status: "supported", when: new Date(Date.now() - 3_600_000) });
    await tag(tagId, claims);

    // One mandate's plan names the strong reader...
    const planner = await seedGrantWithJob({ funderId: await seedUser("excl-planner"), budgetMicroUsd: 50_000_000 });
    await rawQuery(`UPDATE grants SET plan = $2::jsonb WHERE id = $1`, [
      planner.grantId,
      JSON.stringify({ strategy: "s", items: [{ action: "sweep", partition: slug, variant: "strong", rationale: "r" }] }),
    ]);
    await materializePlanItems(planner.grantId);
    const rows = await rawQuery<{ id: string; variant: string }>(
      `SELECT id, variant FROM actions WHERE exclusion_group = $1`,
      [`consistency:${tagId}`]
    );
    const standard = rows.find((r) => r.variant === "standard")!.id;
    const strong = rows.find((r) => r.variant === "strong")!.id;

    // ...and another's officer commissions the standard one first.
    const other = await seedGrantWithJob({ funderId: await seedUser("excl-officer"), budgetMicroUsd: 50_000_000 });
    const first = await commissionAction({
      payer: { kind: "grant", grantId: other.grantId },
      actionId: standard,
      budgetMicroUsd: 1_000_000,
      commissionedBy: "program_officer",
    });
    expect(first).toMatchObject({ ok: true, status: "commissioned" });

    // The plan's variant is not funded beside it, and a commission on it charges nothing.
    await fundGrantSelfActions();
    const again = await commissionAction({
      payer: { kind: "grant", grantId: planner.grantId },
      actionId: strong,
      budgetMicroUsd: 1_000_000,
      commissionedBy: "grantmaker",
    });
    expect(again).toMatchObject({ ok: true, status: "already_commissioned" });
    const live = await rawQuery<{ action_id: string; grant_id: string }>(
      `SELECT action_id, grant_id FROM action_allocations
        WHERE exclusion_group = $1 AND released_at IS NULL`,
      [`consistency:${tagId}`]
    );
    expect(live).toEqual([{ action_id: standard, grant_id: other.grantId }]);
  });
});
