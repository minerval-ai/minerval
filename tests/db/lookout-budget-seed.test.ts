/**
 * Starting budgets for the lookouts posted before lookouts held budgets
 * (migration 0239_lookout_budgets; lookout-budget-seed.ts). Each marked
 * lookout is given, once, about two weeks of runs at its heartbeat at the
 * run's cap, moved from its node's fund (each share keeping its funder) or
 * its mandate's escrow, capped by what that has room for; one that cannot
 * be given a run's worth is paused, and one its poster paused is given
 * nothing. Every poster is told in one note what was done for each of its
 * lookouts.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { rawQuery } from "../../src/db/client.js";
import { LOOKOUT_BUDGET_GROUP, lookoutBudgetState } from "../../src/services/lookout-budget-service.js";
import { seedLookoutBudgets, seedRuns } from "../../src/services/lookout-budget-seed.js";
import { createLookout, fundLookoutRuns, getLookout, lookoutRunCostMicroUsd } from "../../src/services/lookout-service.js";
import { addToNodeFund, nodeFundLeftMicroUsd } from "../../src/services/node-fund-service.js";
import { OWL, creditOwls, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

const BRIEF = "Watch the retraction record behind the sources this node's verdict rests on.";

/** A lookout as the migration leaves one posted before budgets: marked, with nothing in its charge. */
async function oldLookout(poster: { grantId: string } | { nodeId: string }, title: string, heartbeatHours = 24) {
  const created = await createLookout({ ...poster, title, brief: BRIEF, heartbeatHours, triggers: ["retraction"], createdBy: "test" });
  if (!created.ok) throw new Error(created.message);
  await rawQuery(`UPDATE lookouts SET budget_seed_pending = true WHERE id = $1`, [created.lookoutId]);
  return created.lookoutId;
}

async function fundedNode(owlsByFunder: number[]) {
  const node = await seedClaim("a node with a watch");
  const funders: string[] = [];
  for (const owls of owlsByFunder) {
    const u = await seedUser("node funder");
    await creditOwls(u, owls * OWL + OWL);
    const r = await addToNodeFund({ nodeId: node, payer: { kind: "user", userId: u }, amountMicroUsd: owls * OWL, reason: "funding" });
    if (!r.ok) throw new Error(r.message);
    funders.push(u);
  }
  return { node, funders };
}

const nodeNotes = (nodeId: string) =>
  rawQuery<{ body: string; sender_kind: string; trigger: string }>(
    `SELECT body, sender_kind, trigger FROM node_messages WHERE node_id = $1 AND body LIKE 'Lookouts now hold%'`,
    [nodeId]
  );

describe("starting budgets for lookouts posted before budgets", () => {
  it("the migration marks every lookout not retired", () => {
    const sql = readFileSync(new URL("../../src/db/migrations/0239_lookout_budgets.sql", import.meta.url), "utf8");
    expect(sql).toContain(`UPDATE "lookouts" SET "budget_seed_pending" = true WHERE "status" <> 'retired';`);
  });

  it("moves two weeks of runs from a node's fund, keeping each funder, capped by the fund, and pauses one it cannot cover", async () => {
    const cap = lookoutRunCostMicroUsd();
    const { node, funders } = await fundedNode([10, 10]);
    const daily = await oldLookout({ nodeId: node }, "Daily watch", 24);
    const hourly = await oldLookout({ nodeId: node }, "Hourly watch", 1);
    const paused = await oldLookout({ nodeId: node }, "Paused watch", 24);
    await rawQuery(`UPDATE lookouts SET status = 'paused' WHERE id = $1`, [paused]);

    expect(await seedLookoutBudgets()).toBeGreaterThanOrEqual(3);
    // The daily watch: 14 runs at the cap, from both funders' shares.
    expect((await lookoutBudgetState(daily)).heldMicroUsd).toBe(seedRuns(24) * cap);
    const shares = await rawQuery<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM action_allocations
        WHERE exclusion_group = $1 AND action_id IS NULL AND released_at IS NULL`,
      [LOOKOUT_BUDGET_GROUP(daily)]
    );
    expect(shares.map((r) => r.user_id).sort()).toEqual([...funders].sort());
    // The hourly watch would need 336 runs; it gets what the fund had left.
    expect((await lookoutBudgetState(hourly)).heldMicroUsd).toBe(20 * OWL - seedRuns(24) * cap);
    expect(await nodeFundLeftMicroUsd(node)).toBe(0);
    // The one its Steward paused is given nothing and stays paused by its Steward.
    expect((await lookoutBudgetState(paused)).heldMicroUsd).toBe(0);
    expect(await getLookout(paused)).toMatchObject({ status: "paused", paused_for_fund: false });

    // One note to the node's inbox, listing all three.
    const notes = await nodeNotes(node);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ sender_kind: "system", trigger: "lookout_flag" });
    const body = notes[0]!.body;
    expect(body).toContain(`"Daily watch" (${daily}): ${(seedRuns(24) * cap) / OWL} owls moved from this node's fund into its budget`);
    expect(body).toContain("that lasts about 14 days if every run costs the cap");
    expect(body).toContain(`"Hourly watch" (${hourly}):`);
    expect(body).toContain("this node's fund had no more room");
    expect(body).toContain(`"Paused watch" (${paused}): you had paused it, so no money was moved`);
    expect(body).toContain("update_lookout budget_owls raises or lowers a lookout's budget");

    // Once only.
    await seedLookoutBudgets();
    expect((await lookoutBudgetState(daily)).heldMicroUsd).toBe(seedRuns(24) * cap);
    expect(await nodeNotes(node)).toHaveLength(1);

    // A node whose fund cannot cover a run: paused, and its Steward told.
    const poor = await fundedNode([0.25]);
    const starved = await oldLookout({ nodeId: poor.node }, "Starved watch", 24);
    // Not paused for want of a budget before it is seeded.
    await fundLookoutRuns();
    expect(await getLookout(starved)).toMatchObject({ status: "active" });
    await seedLookoutBudgets();
    expect(await getLookout(starved)).toMatchObject({ status: "paused", paused_for_fund: true });
    expect(await nodeFundLeftMicroUsd(poor.node)).toBe(0.25 * OWL);
    const [told] = await nodeNotes(poor.node);
    expect(told!.body).toContain(`"Starved watch" (${starved}): paused, and no money was moved: this node's fund had room for 0.25 owls`);
  });

  it("moves two weeks of runs from a mandate's escrow, and pauses a mandate's lookout its escrow cannot cover", async () => {
    const cap = lookoutRunCostMicroUsd();
    const funder = await seedUser("mandate funder");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50 * OWL });
    const watch = await oldLookout({ grantId }, "Mandate watch", 12);
    await seedLookoutBudgets();
    expect((await lookoutBudgetState(watch)).heldMicroUsd).toBe(seedRuns(12) * cap);
    expect(seedRuns(12)).toBe(28);
    const [held] = await rawQuery<{ grant_id: string }>(
      `SELECT grant_id FROM action_allocations WHERE exclusion_group = $1 AND action_id IS NULL AND released_at IS NULL`,
      [LOOKOUT_BUDGET_GROUP(watch)]
    );
    expect(held!.grant_id).toBe(grantId);
    const inbox = await rawQuery<{ kind: string; summary: string }>(
      `SELECT kind, summary FROM mandate_inbox WHERE grant_id = $1`,
      [grantId]
    );
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.kind).toBe("notice");
    expect(inbox[0]!.summary).toContain(`"Mandate watch" (${watch}): ${(28 * cap) / OWL} owls moved from the mandate's escrow`);
    expect(inbox[0]!.summary).toContain("At a run every 12h, that lasts about 14 days");

    const poorFunder = await seedUser("poor mandate funder");
    const poor = await seedGrantWithJob({ funderId: poorFunder, budgetMicroUsd: 0.5 * OWL });
    const starved = await oldLookout({ grantId: poor.grantId }, "Starved mandate watch", 24);
    await seedLookoutBudgets();
    expect(await getLookout(starved)).toMatchObject({ status: "paused", paused_for_fund: true });
    expect((await lookoutBudgetState(starved)).heldMicroUsd).toBe(0);
    const [told] = await rawQuery<{ summary: string }>(`SELECT summary FROM mandate_inbox WHERE grant_id = $1`, [poor.grantId]);
    expect(told!.summary).toContain(`"Starved mandate watch" (${starved}): paused, and no money was moved`);
  });
});
