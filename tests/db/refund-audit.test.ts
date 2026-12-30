/**
 * scripts/refund-audit.ts against real Postgres: what closed mandates still
 * owe, measured as at the close, and cleared by a refund whatever its key.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { refundUnspentBudget } from "../../src/services/budget-job-service.js";
import { auditRefunds } from "../../scripts/refund-audit.js";
import { seedAllocation, seedGrantWithJob, seedLlmUsage, seedUser } from "./helpers.js";

const rowFor = async (grantId: string) => (await auditRefunds()).owed.find((r) => r.grantId === grantId);
const close = (jobId: string) =>
  rawQuery(`UPDATE budget_jobs SET status = 'completed', completed_at = now() WHERE id = $1`, [jobId]);
const refund = (userId: string, jobId: string, amount: number, key: string) =>
  rawQuery(
    `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, job_id, idempotency_key)
     VALUES ($1, $2, 'escrow_refund', $3, $4)`,
    [userId, amount, jobId, key]
  );

describe("auditRefunds", () => {
  it("finds a short refund, leaves out what was metered after the close, and is cleared by a correction", async () => {
    const funder = await seedUser("audit-short");
    const { grantId, jobId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 1_000_000, grantStatus: "completed" });
    await seedAllocation({ group: `dbtest:audit:${grantId}`, grantId, amountMicroUsd: 300_000, spentMicroUsd: 300_000, released: true });
    await seedLlmUsage({ jobId, costMicroUsd: 350_000 });
    await close(jobId);
    await seedLlmUsage({ jobId, costMicroUsd: 40_000 });
    await refund(funder, jobId, 200_000, `escrow_refund:${jobId}:${funder}`);

    const row = await rowFor(grantId);
    expect(row).toMatchObject({ committedMicroUsd: 350_000, meteredAfterCloseMicroUsd: 40_000, shortMicroUsd: 450_000 });
    expect(row!.shortfalls).toEqual([
      { to: { userId: funder }, owedMicroUsd: 650_000, paidMicroUsd: 200_000, shortMicroUsd: 450_000 },
    ]);

    await refund(funder, jobId, 450_000, `escrow_refund_correction:${jobId}:${funder}`);
    expect(await rowFor(grantId)).toBeUndefined();
  });

  it("says nothing of a mandate refunded in full, one with regrants returned to it after it closed included", async () => {
    const funder = await seedUser("audit-ok");
    const source = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 1_000_000, grantStatus: "completed" });
    const target = await seedGrantWithJob({ funderId: await seedUser("audit-ok-target"), budgetMicroUsd: 300_000, withEscrowHold: false });
    await rawQuery(`INSERT INTO regrants (from_grant_id, to_grant_id, amount_micro_usd) VALUES ($1, $2, 300000)`, [
      source.grantId,
      target.grantId,
    ]);
    await seedLlmUsage({ jobId: source.jobId, costMicroUsd: 100_000 });
    await close(source.jobId);
    const settle = (m: { jobId: string }, userId: string, budgetMicroUsd: number) =>
      refundUnspentBudget({ id: m.jobId, userId, budgetMicroUsd });
    expect(await settle(source, funder, 1_000_000)).toBe(600_000);

    await rawQuery(`UPDATE grants SET status = 'completed' WHERE id = $1`, [target.grantId]);
    await close(target.jobId);
    expect(await settle(target, funder, 300_000)).toBe(300_000);

    expect(await rowFor(source.grantId)).toBeUndefined();
    expect(await rowFor(target.grantId)).toBeUndefined();
  });

  it("leaves the ledger as it was", async () => {
    const before = await rawQuery(`SELECT count(*)::int AS n FROM owl_ledger`);
    await auditRefunds();
    expect(await rawQuery(`SELECT count(*)::int AS n FROM owl_ledger`)).toEqual(before);
  });
});
