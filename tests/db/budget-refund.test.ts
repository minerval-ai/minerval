/**
 * refundUnspentBudget (src/services/budget-job-service.ts) against real
 * Postgres: grant-backed escrow accounting (consumed pro-rata shares +
 * metering no share accounts for, regrants-out held
 * back, outstanding allocations released first), and the regrant-return
 * path — a live source's share is stamped on the regrant WITHOUT
 * crediting its budget, a dead source's share goes to its funder's owl
 * balance exactly once.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { refundUnspentBudget } from "../../src/services/budget-job-service.js";
import { completeAction } from "../../src/services/action-service.js";
import { createRegrant, grantEscrowBreakdown, regrantsOutMicroUsd } from "../../src/services/regrant-service.js";
import {
  seedUser,
  seedGrantWithJob,
  seedAllocation,
  seedAction,
  seedLlmUsage,
  getAllocation,
  ledgerRows,
  jobBudget,
} from "./helpers.js";

describe("refundUnspentBudget — plain (non-grant) job", () => {
  it("refunds budget minus metered llm_usage to the escrow holder, once", async () => {
    const funder = await seedUser("refund-plain");
    const [job] = await rawQuery<{ id: string }>(
      `INSERT INTO budget_jobs (user_id, kind, budget_micro_usd, status)
       VALUES ($1, 'deep_decomposition', 500000, 'completed') RETURNING id`,
      [funder]
    );
    await rawQuery(
      `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, job_id)
       VALUES ($1, -500000, 'escrow_hold', $2)`,
      [funder, job!.id]
    );
    await seedLlmUsage({ jobId: job!.id, costMicroUsd: 100_000 });

    const refunded = await refundUnspentBudget({
      id: job!.id,
      userId: funder,
      budgetMicroUsd: 500_000,
    });
    expect(refunded).toBe(400_000);
    const rows = await ledgerRows(funder);
    const refunds = rows.filter((r) => r.reason === "escrow_refund");
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0]!.amount_micro_usd)).toBe(400_000);

    // Idempotent: a second settlement pass refunds nothing more.
    const again = await refundUnspentBudget({
      id: job!.id,
      userId: funder,
      budgetMicroUsd: 500_000,
    });
    expect(again).toBe(0);
    expect(
      (await ledgerRows(funder)).filter((r) => r.reason === "escrow_refund")
    ).toHaveLength(1);
  });
});

describe("refundUnspentBudget — grant-backed job accounting", () => {
  it("releases outstanding allocations first, counts shares + non-ledger metering, holds back regrants out", async () => {
    const funder = await seedUser("refund-grant");
    const { grantId, jobId } = await seedGrantWithJob({
      funderId: funder,
      budgetMicroUsd: 1_000_000,
      grantStatus: "completed",
      jobStatus: "completed",
    });
    // A live regrant target so 200k of the budget is committed elsewhere.
    const otherFunder = await seedUser("refund-grant-target");
    const target = await seedGrantWithJob({
      funderId: otherFunder,
      budgetMicroUsd: 0,
      withEscrowHold: false,
    });
    await rawQuery(
      `INSERT INTO regrants (from_grant_id, to_grant_id, amount_micro_usd)
       VALUES ($1, $2, 200000)`,
      [grantId, target.grantId]
    );

    // An outstanding allocation: 150k placed, 100k consumed as its share.
    const group = `dbtest:refund-grant:${grantId}`;
    const alloc = await seedAllocation({
      group,
      grantId,
      amountMicroUsd: 150_000,
      spentMicroUsd: 100_000,
    });

    // Metering: 130k on the job, of which the 100k consumed share accounts
    // for all but 30k (the Grantmaker's chat, say): the share is NOT counted
    // a second time as metered spend.
    await seedLlmUsage({ jobId, costMicroUsd: 130_000 });

    // unspent = 1,000,000 − (shares 100k + nonledger 30k) − regrants 200k
    const refunded = await refundUnspentBudget({
      id: jobId,
      userId: funder,
      budgetMicroUsd: 1_000_000,
    });
    expect(refunded).toBe(670_000);

    // The outstanding allocation was released before the refund math.
    const released = await getAllocation(alloc);
    expect(released.released_at).not.toBeNull();
    expect(Number(released.spent_micro_usd)).toBe(100_000);

    const refunds = (await ledgerRows(funder)).filter(
      (r) => r.reason === "escrow_refund"
    );
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0]!.amount_micro_usd)).toBe(670_000);
    expect(refunds[0]!.idempotency_key).toBe(
      `escrow_refund:${jobId}:${funder}`
    );

    // Exactly once per contributor: a re-run refunds nothing more.
    expect(
      await refundUnspentBudget({
        id: jobId,
        userId: funder,
        budgetMicroUsd: 1_000_000,
      })
    ).toBe(0);
    expect(
      (await ledgerRows(funder)).filter((r) => r.reason === "escrow_refund")
    ).toHaveLength(1);
  });
});

describe("refundUnspentBudget — a ledger row that ran more than once (#1811)", () => {
  /** One commissioned pass on `actionId`, metered to the mandate's job and settled. */
  async function runPass(m: { grantId: string; jobId: string }, group: string, actionId: string, budget: number, cost: number) {
    // A row is reused for each pass on its node: reopened, then run.
    await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [actionId]);
    await seedAllocation({ group, actionId, grantId: m.grantId, amountMicroUsd: budget });
    await seedLlmUsage({ jobId: m.jobId, costMicroUsd: cost });
    await completeAction(actionId, cost, { meteredJobId: m.jobId });
  }

  it("counts each pass once, and returns what the mandate's own figures say is left", async () => {
    const funder = await seedUser("refund-reused");
    const m = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 1_000_000 });
    const group = `dbtest:refund-reused:${m.grantId}`;
    const actionId = await seedAction({ group, costMicroUsd: 300_000 });
    await runPass(m, group, actionId, 300_000, 250_000);
    await runPass(m, group, actionId, 300_000, 200_000);
    // An overrun is in the shares too, as an allocation already spent.
    await runPass(m, group, actionId, 100_000, 120_000);
    // The chat with the funder, in no share.
    await seedLlmUsage({ jobId: m.jobId, costMicroUsd: 30_000 });

    const before = await grantEscrowBreakdown({ id: m.grantId, budgetJobId: m.jobId });
    expect(before).toMatchObject({ spent: 600_000, outsideLedger: 30_000, held: 0 });
    const refunded = await refundUnspentBudget({ id: m.jobId, userId: funder, budgetMicroUsd: 1_000_000 });
    expect(refunded).toBe(1_000_000 - before.committed);
    expect(refunded).toBe(400_000);
  });

  it("does not count a mandate's pass again because another mandate ran the row after it", async () => {
    const funder = await seedUser("refund-reused-a");
    const a = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 1_000_000 });
    const b = await seedGrantWithJob({ funderId: await seedUser("refund-reused-b"), budgetMicroUsd: 1_000_000 });
    const group = `dbtest:refund-reused-by-other:${a.grantId}`;
    const actionId = await seedAction({ group, costMicroUsd: 300_000 });
    await runPass(a, group, actionId, 300_000, 250_000);
    await runPass(b, group, actionId, 300_000, 200_000);
    expect(await refundUnspentBudget({ id: a.jobId, userId: funder, budgetMicroUsd: 1_000_000 })).toBe(750_000);
  });
});

describe("refundUnspentBudget — regrant-return path", () => {
  async function regrantedPair() {
    const sourceFunder = await seedUser("regret-src");
    const source = await seedGrantWithJob({
      funderId: sourceFunder,
      budgetMicroUsd: 1_000_000,
    });
    const targetFunder = await seedUser("regret-tgt");
    const target = await seedGrantWithJob({
      funderId: targetFunder,
      budgetMicroUsd: 0,
      withEscrowHold: false,
    });
    const made = await createRegrant({
      fromGrantId: source.grantId,
      toGrantId: target.grantId,
      owls: 0.3,
    });
    expect(made.ok).toBe(true);
    expect(await jobBudget(target.jobId)).toBe(300_000);
    return { sourceFunder, source, targetFunder, target };
  }

  it("live source: stamps refunded_micro_usd WITHOUT crediting the source's budget", async () => {
    const { sourceFunder, source, targetFunder, target } =
      await regrantedPair();

    // The target settles untouched: its whole budget is the regrant.
    const refunded = await refundUnspentBudget({
      id: target.jobId,
      userId: targetFunder,
      budgetMicroUsd: 300_000,
    });
    expect(refunded).toBe(300_000);

    // The regrant row carries the return...
    const [r] = await rawQuery<{ refunded_micro_usd: string }>(
      `SELECT refunded_micro_usd FROM regrants WHERE from_grant_id = $1`,
      [source.grantId]
    );
    expect(Number(r!.refunded_micro_usd)).toBe(300_000);
    // ...the source's budget was NOT credited (that would mint money — the
    // regrant never debited it; it only counted as committed)...
    expect(await jobBudget(source.jobId)).toBe(1_000_000);
    // ...its committed regrants-out drop to zero (headroom restored)...
    expect(await regrantsOutMicroUsd(source.grantId)).toBe(0);
    // ...and nobody's owl balance was touched.
    const srcRows = await ledgerRows(sourceFunder);
    expect(srcRows.filter((x) => x.reason === "escrow_refund")).toHaveLength(0);
    expect(
      (await ledgerRows(targetFunder)).filter(
        (x) => x.reason === "escrow_refund"
      )
    ).toHaveLength(0);
  });

  it("dead source: credits the source funder's owls exactly once", async () => {
    const { sourceFunder, source, targetFunder, target } =
      await regrantedPair();
    // The source mandate settled and closed before the target did.
    await rawQuery(`UPDATE grants SET status = 'completed' WHERE id = $1`, [
      source.grantId,
    ]);
    await rawQuery(
      `UPDATE budget_jobs SET status = 'completed' WHERE id = $1`,
      [source.jobId]
    );

    const refunded = await refundUnspentBudget({
      id: target.jobId,
      userId: targetFunder,
      budgetMicroUsd: 300_000,
    });
    expect(refunded).toBe(300_000);

    const [r] = await rawQuery<{ id: string; refunded_micro_usd: string }>(
      `SELECT id, refunded_micro_usd FROM regrants WHERE from_grant_id = $1`,
      [source.grantId]
    );
    expect(Number(r!.refunded_micro_usd)).toBe(300_000);
    // The share reaches the dead source's funder as owls — once, with the
    // regrant-scoped idempotency key.
    const credits = (await ledgerRows(sourceFunder)).filter(
      (x) => x.reason === "escrow_refund"
    );
    expect(credits).toHaveLength(1);
    expect(Number(credits[0]!.amount_micro_usd)).toBe(300_000);
    expect(credits[0]!.idempotency_key).toBe(
      `escrow_refund:${target.jobId}:regrant:${r!.id}`
    );
    // The dead source's budget is NOT credited either.
    expect(await jobBudget(source.jobId)).toBe(1_000_000);
  });

  // Regression (found by this harness): a re-run used to see totalHeld=0
  // (the fully-refunded regrant fell out of the basis) and the owner
  // fallback minted the whole unspent amount from nothing. Fixed: shares
  // are based on ORIGINAL regrant amounts and the stamp is set-to-target,
  // so a replayed settlement is a no-op end to end.
  it("a re-run after a fully-returned regrant mints nothing new", async () => {
    const { sourceFunder, targetFunder, target } = await regrantedPair();
    const first = await refundUnspentBudget({
      id: target.jobId,
      userId: targetFunder,
      budgetMicroUsd: 300_000,
    });
    expect(first).toBe(300_000);

    const again = await refundUnspentBudget({
      id: target.jobId,
      userId: targetFunder,
      budgetMicroUsd: 300_000,
    });
    expect(again).toBe(0);
    // Neither the target owner nor the source funder gained anything.
    expect(
      (await ledgerRows(targetFunder)).filter(
        (x) => x.reason === "escrow_refund"
      )
    ).toHaveLength(0);
    expect(
      (await ledgerRows(sourceFunder)).filter(
        (x) => x.reason === "escrow_refund"
      )
    ).toHaveLength(0);
  });
});

describe("cancelBudgetJob on a grant's escrow", () => {
  // Regression: cancelling a grant-backed job through the budget-job
  // cancel refunded the escrow but left the grant 'active', so the mandate
  // could still regrant (or spawn from) money already returned to its
  // funder — and the share returning to that "dead" source was credited to
  // the funder a second time.
  it("cancels the grant with the job; the refunded mandate can no longer regrant", async () => {
    const { cancelBudgetJob } = await import(
      "../../src/services/budget-job-service.js"
    );
    const funder = await seedUser("cancel-grant-job");
    const source = await seedGrantWithJob({
      funderId: funder,
      budgetMicroUsd: 1_000_000,
    });
    const target = await seedGrantWithJob({
      funderId: funder,
      budgetMicroUsd: 0,
      withEscrowHold: false,
    });

    const res = await cancelBudgetJob({ jobId: source.jobId, userId: funder });
    expect(res).toEqual({ ok: true, refundedMicroUsd: 1_000_000 });
    const [grant] = await rawQuery<{ status: string }>(
      `SELECT status FROM grants WHERE id = $1`,
      [source.grantId]
    );
    expect(grant!.status).toBe("cancelled");

    const regrant = await createRegrant({
      fromGrantId: source.grantId,
      toGrantId: target.grantId,
      owls: 0.5,
    });
    expect(regrant.ok).toBe(false);
    if (!regrant.ok) expect(regrant.code).toBe("SOURCE_NOT_FOUND");
    expect(await jobBudget(target.jobId)).toBe(0);
    const refunds = (await ledgerRows(funder)).filter(
      (r) => r.reason === "escrow_refund"
    );
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0]!.amount_micro_usd)).toBe(1_000_000);
  });
});

describe("contribution racing cancellation", () => {
  // Regression (found by a live-DB probe): addBudget used to commit the
  // hold and reverse it afterwards when the status guard failed. A
  // settlement racing that window counted the doomed hold in its pro-rata
  // basis, paying the contributor a share of the funder's refund ON TOP of
  // the reversal — escrow silently redistributed. The transactional
  // hold+increment makes the hold visible only when the contribution
  // really landed, so under any interleaving the contributor's money is
  // conserved.
  it("CONCURRENCY: contribute × cancel conserves the contributor's owls (10 rounds)", async () => {
    const { contributeToBudgetJob, cancelBudgetJob } = await import(
      "../../src/services/budget-job-service.js"
    );
    for (let i = 0; i < 10; i++) {
      const funder = await seedUser(`race-funder-${i}`);
      const contributor = await seedUser(`race-contrib-${i}`);
      await rawQuery(
        `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason)
         VALUES ($1, 3000000, 'purchase'), ($2, 3000000, 'purchase')`,
        [funder, contributor]
      );
      const [job] = await rawQuery<{ id: string }>(
        `INSERT INTO budget_jobs (user_id, kind, budget_micro_usd, status)
         VALUES ($1, 'deep_decomposition', 1000000, 'running') RETURNING id`,
        [funder]
      );
      await rawQuery(
        `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, job_id)
         VALUES ($1, -1000000, 'escrow_hold', $2)`,
        [funder, job!.id]
      );
      await Promise.all([
        contributeToBudgetJob({ jobId: job!.id, userId: contributor, owls: 2 }),
        cancelBudgetJob({ jobId: job!.id, userId: funder }),
      ]);
      const [bal] = await rawQuery<{ t: string }>(
        `SELECT COALESCE(SUM(amount_micro_usd), 0) AS t FROM owl_ledger
          WHERE user_id = $1`,
        [contributor]
      );
      const [jobRow] = await rawQuery<{ status: string }>(
        `SELECT status FROM budget_jobs WHERE id = $1`,
        [job!.id]
      );
      // Whatever the interleaving: a cancelled job leaves the contributor
      // whole (contribution reversed by rollback, or landed and refunded).
      if (jobRow!.status === "cancelled") {
        expect(Number(bal!.t), `round ${i}`).toBe(3_000_000);
      }
    }
  });
});
