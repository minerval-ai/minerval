/**
 * assess_text as a mandate, against real Postgres: funding it (the balance
 * guard, the escrow), its fixed words with the passage in its notes, public
 * from the moment it is bought with "a reader" as its funder, the planning
 * pass priced at half the Grantmaker's fifth, and the plan running as
 * drafted with no approval step and nothing put before it.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";

// The Grantmaker's planning stands in.
const planner = vi.hoisted(() => ({ items: [] as Array<Record<string, unknown>> }));
vi.mock("../../src/llm/agents/grantor.js", () => ({
  runGrantor: vi.fn(async () => ({ strategy: "The figure first.", items: planner.items })),
}));

import { rawQuery } from "../../src/db/client.js";
import { OWL, creditOwls, owlBalance, seedClaim, seedUser } from "./helpers.js";
import { createTextMandate, textMandateText } from "../../src/services/text-mandate-service.js";
import { PLANNING_GROUP, reconcileActions } from "../../src/services/action-service.js";
import { getPublicMandate } from "../../src/services/mandate-service.js";
import { resetAllocationPolicyCache } from "../../src/services/allocation-policy-service.js";
import { processNextEngineAction } from "../../src/workers/engine-executor.js";

const PASSAGE =
  "The model was trained with about 5e26 FLOPs, more than any model before it. " +
  "Its training run took four months on a cluster of 100,000 accelerators.";

async function grant(id: string) {
  const [g] = await rawQuery<{
    status: string;
    name: string;
    policy: string;
    scope_claim_id: string | null;
    mandate: Record<string, unknown>;
    plan: { items: Array<{ action: string; claim_id?: string }> } | null;
  }>(`SELECT status, name, policy, scope_claim_id, mandate, plan FROM grants WHERE id = $1`, [id]);
  return g!;
}

/** Leave only this mandate live, so the workers pick it. */
async function only(grantId: string) {
  await rawQuery(
    `UPDATE grants SET status = 'completed' WHERE id <> $1 AND status IN ('active', 'planning', 'pending_approval')`,
    [grantId]
  );
  await rawQuery(`UPDATE actions SET status = 'cancelled' WHERE status = 'open' AND target_ref <> $1`, [grantId]);
}

beforeAll(async () => {
  await rawQuery(
    `UPDATE grants SET status = 'completed'
      WHERE is_platform = true OR policy IN ('general', 'governance')`
  );
  await rawQuery(`UPDATE grants SET status = 'completed' WHERE status IN ('planning', 'active')`);
  resetAllocationPolicyCache();
});

describe("funding the assessment of a passage", () => {
  it("takes a budget above nothing, and only what the balance covers", async () => {
    const reader = await seedUser("passage-reader");
    expect(await createTextMandate({ userId: reader, text: PASSAGE, budgetOwls: 0 })).toMatchObject({
      ok: false,
      code: "BAD_BUDGET",
    });
    expect(await createTextMandate({ userId: reader, text: PASSAGE, budgetOwls: 10 })).toMatchObject({
      ok: false,
      code: "INSUFFICIENT_OWLS",
    });
    expect(await owlBalance(reader)).toBe(0);
    const [{ n }] = await rawQuery<{ n: string }>(
      `SELECT count(*) AS n FROM budget_jobs WHERE user_id = $1`,
      [reader]
    );
    expect(Number(n)).toBe(0);
  });

  it("escrows the budget and opens a public mandate in fixed words, the passage in its notes, its funder a reader", async () => {
    const reader = await seedUser("passage-reader");
    await creditOwls(reader, 15 * OWL);
    const funded = await createTextMandate({ userId: reader, text: PASSAGE, budgetOwls: 10 });
    expect(funded.ok).toBe(true);
    if (!funded.ok) return;
    expect(funded.grantmakerShareOwls).toBe(2);
    expect(await owlBalance(reader)).toBe(5 * OWL);

    const g = await grant(funded.grantId);
    const words = textMandateText(PASSAGE, 10);
    expect(g).toMatchObject({ status: "planning", policy: "agent", scope_claim_id: null, name: words.title });
    expect(g.name.startsWith('Assess the claims of a passage: "The model was trained')).toBe(true);
    expect(g.mandate).toMatchObject({
      origin: "assess_text",
      grantmaker_share_owls: 2,
      funder_named: false,
      funder_stake: null,
      notes: `The passage, as submitted:\n\n${PASSAGE}`,
    });

    const page = await getPublicMandate(funded.grantId);
    expect(page).not.toBeNull();
    expect(page!.manager).toBe("a reader");
    expect(page!.funder).toEqual({ shown_as: "a reader", named: false, declared: true, stake: null });
  });
});

describe("the Grantmaker's fifth", () => {
  it("prices the planning pass at half of it and runs the plan as drafted, with no approval step", async () => {
    const reader = await seedUser("passage-reader");
    await creditOwls(reader, 10 * OWL);
    const claimId = await seedClaim("The model was trained with about 5e26 FLOPs");
    const funded = await createTextMandate({ userId: reader, text: PASSAGE, budgetOwls: 10 });
    if (!funded.ok) throw new Error(funded.message);
    await only(funded.grantId);
    await reconcileActions();
    await only(funded.grantId);

    const [planning] = await rawQuery<{ cost_est_micro_usd: string }>(
      `SELECT cost_est_micro_usd FROM actions WHERE exclusion_group = $1`,
      [PLANNING_GROUP(funded.grantId)]
    );
    // A fifth of 10 owls is 2 owls; planning takes half.
    expect(Number(planning!.cost_est_micro_usd)).toBe(1 * OWL);

    planner.items = [{ action: "assess", claim_id: claimId, rationale: "the passage's figure", variant: "standard" }];
    const ran = await processNextEngineAction();
    expect(ran).toMatchObject({ status: "processed", kind: "grant_planning", ok: true });
    const g = await grant(funded.grantId);
    expect(g.status).toBe("active");
    // Nothing is put before the plan: a passage has no claim of its own.
    expect(g.plan!.items.map((i) => [i.action, i.claim_id])).toEqual([["assess", claimId]]);
  });
});
