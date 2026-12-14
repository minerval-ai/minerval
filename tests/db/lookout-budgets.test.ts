/**
 * A mandate's lookout's budget over real SQL (docs/allocation.md, "A
 * lookout's budget"; lookout-budget-service.ts, lookout-service.ts
 * fundLookoutRuns). The poster places a budget from the mandate's escrow;
 * it pays for the lookout's runs and what they commission: each run is
 * placed with what the budget holds, and what it does not spend stays in
 * the budget. A budget that cannot pay for a run pauses the lookout and
 * tells the mandate's inbox; topping it up resumes it. A run placed with
 * less than the cap, but at least the floor, works to that budget. The
 * poster lowers it or gives it back, and the lookout gives back from inside
 * its run (return_budget). A retired lookout's budget goes back on the
 * tick. Research a lookout commissions reports where report_to names, or
 * to its poster. No mandate pays, through a lookout's budget, for an audit
 * of itself.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { completeAction, ensureAuditAction, openDueAgentRuns } from "../../src/services/action-service.js";
import { fundGrantSelfActions } from "../../src/services/allocation-service.js";
import { commissionAction } from "../../src/services/commission-service.js";
import {
  LOOKOUT_BUDGET_GROUP,
  giveBackFromRun,
  lookoutBudgetState,
  refundLookoutBudget,
  setLookoutBudget,
  settleIdleLookoutBudgets,
} from "../../src/services/lookout-budget-service.js";
import { createLookout, fundLookoutRuns, getLookout, updateLookout } from "../../src/services/lookout-service.js";
import { loadConfig } from "../../src/config.js";
import { executeSpendTool } from "../../src/llm/tools/spend-tools.js";
import { runWithUsageContext, withPassBudget, type RunFunding } from "../../src/llm/usage-context.js";
import { OWL, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

const BRIEF = "Watch the retraction record behind the sources under this mandate's assessed claims.";

/** A mandate with a lookout on it, due now. */
async function mandateLookout(escrowOwls = 50) {
  const funder = await seedUser("lookout budget");
  const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: escrowOwls * OWL });
  const created = await createLookout({
    grantId,
    title: "Retraction watch",
    brief: BRIEF,
    heartbeatHours: 24,
    triggers: ["manual"],
    createdBy: "grantmaker:chat",
  });
  if (!created.ok) throw new Error(created.message);
  await rawQuery(`UPDATE lookouts SET next_due_at = now() - interval '1 minute' WHERE id = $1`, [created.lookoutId]);
  return { funder, grantId, lookoutId: created.lookoutId };
}

async function runRow(lookoutId: string) {
  const [r] = await rawQuery<{ id: string; status: string }>(
    `SELECT id, status FROM actions WHERE exclusion_group = $1 ORDER BY created_at DESC LIMIT 1`,
    [`lookout:${lookoutId}`]
  );
  return r ?? null;
}

/** What of the mandate's escrow is placed and not spent or released. */
async function grantLive(grantId: string): Promise<number> {
  const [r] = await rawQuery<{ n: string }>(
    `SELECT COALESCE(SUM(amount_micro_usd - spent_micro_usd), 0)::text AS n
       FROM action_allocations WHERE grant_id = $1 AND released_at IS NULL AND spent_micro_usd < amount_micro_usd`,
    [grantId]
  );
  return Number(r!.n);
}

const onRun = (lookoutId: string) =>
  rawQuery<{ amount: string; fund_group: string | null; grant_id: string | null }>(
    `SELECT amount_micro_usd::text AS amount, fund_group, grant_id FROM action_allocations
      WHERE exclusion_group = $1 AND released_at IS NULL`,
    [`lookout:${lookoutId}`]
  );

/** Act inside the lookout's run, as its tools do. */
const inRun = <T>(funding: RunFunding, microUsd: number, fn: () => Promise<T>) =>
  runWithUsageContext({ agent: "lookout" }, () => withPassBudget({ microUsd, source: "a lookout run", funding }, fn)).then(
    (r) => r.value
  );

describe("a mandate's lookout's budget", () => {
  it("is placed from the escrow, pays for a run placed with all it holds, and what the run leaves stays in it", async () => {
    const m = await mandateLookout();
    const set = await setLookoutBudget({ lookoutId: m.lookoutId, totalMicroUsd: 5 * OWL, reason: "For the watch." });
    expect(set).toMatchObject({ ok: true, movedMicroUsd: 5 * OWL });
    expect(await lookoutBudgetState(m.lookoutId)).toEqual({ heldMicroUsd: 5 * OWL, outMicroUsd: 0 });
    const held = await rawQuery<{ grant_id: string; fund_group: string | null }>(
      `SELECT grant_id, fund_group FROM action_allocations
        WHERE exclusion_group = $1 AND action_id IS NULL AND released_at IS NULL`,
      [LOOKOUT_BUDGET_GROUP(m.lookoutId)]
    );
    expect(held).toEqual([{ grant_id: m.grantId, fund_group: null }]);
    expect(await grantLive(m.grantId)).toBe(5 * OWL);

    await openDueAgentRuns();
    const row = (await runRow(m.lookoutId))!;
    expect(row.status).toBe("open");
    // The mandate's own funding never pays for a lookout's run.
    await fundGrantSelfActions();
    expect(await onRun(m.lookoutId)).toEqual([]);
    expect(await fundLookoutRuns()).toBeGreaterThanOrEqual(1);
    const drawn = await onRun(m.lookoutId);
    expect(drawn.reduce((t, r) => t + Number(r.amount), 0)).toBe(5 * OWL);
    expect(drawn.every((r) => r.fund_group === LOOKOUT_BUDGET_GROUP(m.lookoutId) && r.grant_id === m.grantId)).toBe(true);
    expect(await lookoutBudgetState(m.lookoutId)).toEqual({ heldMicroUsd: 0, outMicroUsd: 5 * OWL });
    // Drawing it moved nothing more out of the escrow.
    expect(await grantLive(m.grantId)).toBe(5 * OWL);

    await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [row.id]);
    await completeAction(row.id, OWL);
    expect(await lookoutBudgetState(m.lookoutId)).toEqual({ heldMicroUsd: 4 * OWL, outMicroUsd: 0 });

    // Its poster lowers it: the difference is released to the escrow.
    const lowered = await setLookoutBudget({ lookoutId: m.lookoutId, totalMicroUsd: 1.5 * OWL, reason: "Less is needed." });
    expect(lowered).toMatchObject({ ok: true, movedMicroUsd: 2.5 * OWL });
    expect(lowered.ok && lowered.note).toContain("Gave back 2.5 owls");
    expect(await grantLive(m.grantId)).toBe(1.5 * OWL);
    // ...and gives back the rest.
    expect(await refundLookoutBudget({ lookoutId: m.lookoutId, amountMicroUsd: null, reason: "Done." })).toMatchObject({
      ok: true,
      movedMicroUsd: 1.5 * OWL,
    });
    expect(await lookoutBudgetState(m.lookoutId)).toEqual({ heldMicroUsd: 0, outMicroUsd: 0 });
    expect(await grantLive(m.grantId)).toBe(0);
  });

  it("with a budget of 0 does not run: it pauses, the mandate's inbox is told, and topping it up resumes it", async () => {
    const m = await mandateLookout();
    await openDueAgentRuns();
    const row = (await runRow(m.lookoutId))!;
    expect(row.status).toBe("open");
    // Nobody else pays for its run: not the mandate's own funding, not the tick.
    await fundGrantSelfActions();
    await fundLookoutRuns();
    expect(await onRun(m.lookoutId)).toEqual([]);
    expect(await getLookout(m.lookoutId)).toMatchObject({ status: "paused", paused_for_fund: true });
    expect((await runRow(m.lookoutId))!.status).toBe("cancelled");
    expect(await grantLive(m.grantId)).toBe(0);
    const told = await rawQuery<{ kind: string; target_ref: string | null; summary: string }>(
      `SELECT kind, target_ref, summary FROM mandate_inbox WHERE grant_id = $1`,
      [m.grantId]
    );
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: "notice", target_ref: m.lookoutId });
    expect(told[0]!.summary).toContain(`Your lookout "Retraction watch" (${m.lookoutId}) is paused`);
    expect(told[0]!.summary).toContain("It runs every 24h");
    expect(told[0]!.summary).toContain("update_lookout budget_owls");
    // A paused lookout opens no run; a second tick tells nobody again.
    await openDueAgentRuns();
    await fundLookoutRuns();
    expect((await runRow(m.lookoutId))!.status).toBe("cancelled");
    expect(await rawQuery(`SELECT 1 FROM mandate_inbox WHERE grant_id = $1`, [m.grantId])).toHaveLength(1);

    // Its poster gives it a budget: the next tick resumes it, due at once, and its run is placed from it.
    await setLookoutBudget({ lookoutId: m.lookoutId, totalMicroUsd: 3 * OWL, reason: "Now it has one." });
    await fundLookoutRuns();
    expect(await getLookout(m.lookoutId)).toMatchObject({ status: "active", paused_for_fund: false });
    await openDueAgentRuns();
    await fundLookoutRuns();
    expect((await onRun(m.lookoutId)).reduce((t, r) => t + Number(r.amount), 0)).toBe(3 * OWL);
  });

  it("a budget under a run's cap but at least the floor pays for a run that works to that smaller budget", async () => {
    const config = loadConfig() as { capLookoutRunOwls: number; reviewPassFloorOwls: number };
    const before = { capLookoutRunOwls: config.capLookoutRunOwls, reviewPassFloorOwls: config.reviewPassFloorOwls };
    Object.assign(config, { capLookoutRunOwls: 2, reviewPassFloorOwls: 0.5 });
    try {
      const m = await mandateLookout();
      await setLookoutBudget({ lookoutId: m.lookoutId, totalMicroUsd: 0.75 * OWL, reason: "A little." });
      await openDueAgentRuns();
      await fundLookoutRuns();
      const row = (await runRow(m.lookoutId))!;
      expect((await onRun(m.lookoutId)).reduce((t, r) => t + Number(r.amount), 0)).toBe(0.75 * OWL);
      expect(await getLookout(m.lookoutId)).toMatchObject({ status: "active" });
      // A commission: the executor runs it at what was placed, not at the cap (actionBudgetMicroUsd).
      const [placed] = await rawQuery<{ commissioned_by: string; amount: string }>(
        `SELECT commissioned_by, amount_micro_usd::text AS amount FROM action_allocations
          WHERE action_id = $1 AND released_at IS NULL`,
        [row.id]
      );
      expect(placed).toEqual({ commissioned_by: "lookout_budget", amount: String(0.75 * OWL) });
      const { actionBudgetMicroUsd } = await import("../../src/services/action-service.js");
      expect(actionBudgetMicroUsd({ cost_est_micro_usd: 2 * OWL, coverage_micro_usd: 0.75 * OWL, commissioned: true })).toBe(0.75 * OWL);

      // Below the floor it does not run.
      const low = await mandateLookout();
      await setLookoutBudget({ lookoutId: low.lookoutId, totalMicroUsd: 0.4 * OWL, reason: "Too little." });
      await openDueAgentRuns();
      await fundLookoutRuns();
      expect(await onRun(low.lookoutId)).toEqual([]);
      expect(await getLookout(low.lookoutId)).toMatchObject({ status: "paused", paused_for_fund: true });
    } finally {
      Object.assign(config, before);
    }
  });

  it("the lookout gives back from its run first, then from what the budget holds (return_budget)", async () => {
    const m = await mandateLookout();
    await setLookoutBudget({ lookoutId: m.lookoutId, totalMicroUsd: 5 * OWL, reason: "For the watch." });
    await openDueAgentRuns();
    await fundLookoutRuns();
    const row = (await runRow(m.lookoutId))!;
    await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [row.id]);

    // The run has spent 1 of its 5 owls: it may give back up to the 4 it has left.
    const back = await giveBackFromRun({
      lookoutId: m.lookoutId,
      actionId: row.id,
      amountMicroUsd: 2 * OWL,
      runLeftMicroUsd: 4 * OWL,
      reason: "The watch needs less than this.",
    });
    expect(back).toMatchObject({ ok: true, movedMicroUsd: 2 * OWL, fromRunMicroUsd: 2 * OWL });
    expect((await onRun(m.lookoutId)).reduce((t, r) => t + Number(r.amount), 0)).toBe(3 * OWL);
    expect(await grantLive(m.grantId)).toBe(3 * OWL);

    // No more than the run has left comes off it; the rest would come from the budget, which holds nothing now.
    const more = await giveBackFromRun({
      lookoutId: m.lookoutId, actionId: row.id, amountMicroUsd: 5 * OWL, runLeftMicroUsd: OWL, reason: "Less again.",
    });
    expect(more).toMatchObject({ ok: true, movedMicroUsd: OWL, fromRunMicroUsd: OWL });
    expect(await grantLive(m.grantId)).toBe(2 * OWL);
  });

  it("goes back on the tick when the lookout is retired", async () => {
    const m = await mandateLookout();
    await setLookoutBudget({ lookoutId: m.lookoutId, totalMicroUsd: 3 * OWL, reason: "For the watch." });
    expect((await updateLookout({ grantId: m.grantId, lookoutId: m.lookoutId, status: "retired" })).ok).toBe(true);
    expect(await settleIdleLookoutBudgets()).toBeGreaterThanOrEqual(1);
    expect(await lookoutBudgetState(m.lookoutId)).toEqual({ heldMicroUsd: 0, outMicroUsd: 0 });
    expect(await grantLive(m.grantId)).toBe(0);
  });

  it("research the lookout commissions reports where report_to names, or to its poster", async () => {
    const m = await mandateLookout();
    const elsewhere = await seedClaim("the node the report bears on");
    await setLookoutBudget({ lookoutId: m.lookoutId, totalMicroUsd: 5 * OWL, reason: "For the watch." });
    await openDueAgentRuns();
    await fundLookoutRuns();
    const row = (await runRow(m.lookoutId))!;
    await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [row.id]);
    const commission = (input: Record<string, unknown>) =>
      inRun({ actionId: row.id }, 5 * OWL, async () =>
        JSON.parse(
          (await executeSpendTool("commission", {
            kind: "research",
            brief: "Find whether the trial registry entry for the cited study changed its primary outcome, and when.",
            budget_owls: 1,
            ...input,
          }))!
        )
      );

    const toNode = await commission({ report_to: elsewhere });
    expect(toNode).toMatchObject({ success: true });
    expect(toNode.message).toContain(`Its report goes to the inbox of node ${elsewhere}.`);
    const toPoster = await commission({});
    expect(toPoster).toMatchObject({ success: true });
    expect(toPoster.message).toContain(`its report goes to the inbox of mandate ${m.grantId}.`);
    const runs = await rawQuery<{ id: string; deliver_to_node: string | null; grant_id: string | null }>(
      `SELECT id, deliver_to_node, grant_id FROM research_runs WHERE id = ANY($1::uuid[])`,
      [[toNode.research_run_id, toPoster.research_run_id]]
    );
    const byId = new Map(runs.map((r) => [r.id, r]));
    expect(byId.get(toNode.research_run_id)).toMatchObject({ deliver_to_node: elsewhere, grant_id: null });
    expect(byId.get(toPoster.research_run_id)).toMatchObject({ deliver_to_node: null, grant_id: m.grantId });

    const nowhere = await commission({ report_to: "00000000-0000-4000-8000-000000000000" });
    expect(nowhere).toMatchObject({ success: false });
    expect(nowhere.message).toContain("is no active node or mandate");
  });

  it("does not pay, from the mandate's money in its charge, for an audit of that mandate", async () => {
    const m = await mandateLookout();
    await setLookoutBudget({ lookoutId: m.lookoutId, totalMicroUsd: 5 * OWL, reason: "For the watch." });
    const [audit] = await rawQuery<{ id: string }>(
      `INSERT INTO audit_runs (audit_type, context, triggered_by, subject_grant_id)
       VALUES ('anomaly_investigation', 'An audit of the mandate itself.', 'manual', $1) RETURNING id`,
      [m.grantId]
    );
    const auditAction = await ensureAuditAction({ auditRunId: audit!.id, auditType: "anomaly_investigation", triggeredBy: "manual" });

    // From the budget it holds...
    const fromBudget = await commissionAction({
      payer: { kind: "node_fund", group: LOOKOUT_BUDGET_GROUP(m.lookoutId) },
      actionId: auditAction,
      budgetMicroUsd: OWL,
      commissionedBy: "lookout",
    });
    expect(fromBudget).toMatchObject({ ok: false, code: "RECUSED" });

    // ...and from a run that drew it.
    await openDueAgentRuns();
    await fundLookoutRuns();
    const row = (await runRow(m.lookoutId))!;
    const fromRun = await commissionAction({
      payer: { kind: "run", actionId: row.id },
      actionId: auditAction,
      budgetMicroUsd: OWL,
      commissionedBy: "lookout",
    });
    expect(fromRun).toMatchObject({ ok: false, code: "RECUSED" });
  });
});
