/**
 * A run still going, in its mandate's money (regrant-service.ts,
 * runningMeteredSql, #1815): its calls are metered as they are made and its
 * share is written when it settles, and in between the same owls are never
 * both held and spent.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { runWithUsageContext, withPassBudget } from "../../src/llm/usage-context.js";
import { claimAction, completeAction, releaseAction } from "../../src/services/action-service.js";
import { fundGrantSelfActions } from "../../src/services/allocation-service.js";
import { refundUnspentBudget } from "../../src/services/budget-job-service.js";
import { paceRoom } from "../../src/services/pace-service.js";
import { grantEscrowBreakdown, grantEscrowBreakdowns } from "../../src/services/regrant-service.js";
import { meterExternalUsage } from "../../src/services/usage-service.js";
import { OWL, seedAction, seedAllocation, seedGrantWithJob, seedUser } from "./helpers.js";

interface Mandate {
  grantId: string;
  jobId: string;
  funder: string;
  money: () => ReturnType<typeof grantEscrowBreakdown>;
}

async function mandate(escrow: number): Promise<Mandate> {
  const funder = await seedUser("running-spend");
  const { grantId, jobId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: escrow });
  return { grantId, jobId, funder, money: () => grantEscrowBreakdown({ id: grantId, budgetJobId: jobId }) };
}

/** A commissioned row of the mandate's, `hold` placed on it. */
async function row(m: Mandate, hold: number, actionId?: string): Promise<string> {
  const group = `dbtest:running:${m.grantId}`;
  const id = actionId ?? (await seedAction({ group, costMicroUsd: hold }));
  if (actionId) await rawQuery(`UPDATE actions SET status = 'open' WHERE id = $1`, [id]);
  await seedAllocation({ group, actionId: id, grantId: m.grantId, amountMicroUsd: hold });
  return id;
}

const call = (owls: number) =>
  meterExternalUsage({ provider: "elicit", model: "dbtest", units: 1, unitKind: "call", costMicroUsd: owls * OWL });

/** What a run of `actionId` spends, metered as the executors meter it. */
const spend = (m: Mandate, actionId: string, owls: number) =>
  runWithUsageContext({ jobId: m.jobId }, () =>
    withPassBudget({ microUsd: 100 * OWL, source: "a test", funding: { actionId } }, () => call(owls))
  );
const chat = (m: Mandate, owls: number) => runWithUsageContext({ jobId: m.jobId }, () => call(owls));

describe("a run still going", () => {
  it("counts its spend once, beside the chat's, before and after it settles", async () => {
    const m = await mandate(20 * OWL);
    const id = await row(m, 5 * OWL);
    await chat(m, 1);
    expect(await claimAction(id)).toBe(true);
    await spend(m, id, 3);

    expect(await m.money()).toEqual({ spent: 4 * OWL, outsideLedger: OWL, held: 2 * OWL, regrants: 0, prizes: 0, committed: 6 * OWL });
    expect((await grantEscrowBreakdowns([{ id: m.grantId, budgetJobId: m.jobId }])).get(m.grantId)).toEqual(await m.money());
    const room = (await paceRoom(m.grantId, "delegated"))!;
    expect(room.availableMicroUsd).toBe(14 * OWL);
    expect(room.outsideLedgerMicroUsd).toBe(OWL);

    await completeAction(id, 3 * OWL, { meteredJobId: m.jobId });
    expect(await m.money()).toEqual({ spent: 4 * OWL, outsideLedger: OWL, held: 0, regrants: 0, prizes: 0, committed: 4 * OWL });
  });

  it("counts what it spends past its hold as committed", async () => {
    const m = await mandate(20 * OWL);
    const id = await row(m, 2 * OWL);
    await claimAction(id);
    await spend(m, id, 3);
    expect(await m.money()).toMatchObject({ spent: 3 * OWL, held: 0, outsideLedger: OWL, committed: 3 * OWL });
  });

  it("keeps an earlier pass and an attempt that died apart from the run going now", async () => {
    const m = await mandate(20 * OWL);
    const id = await row(m, 5 * OWL);
    await claimAction(id);
    await spend(m, id, 4);
    await completeAction(id, 4 * OWL, { meteredJobId: m.jobId });
    // The same row's next pass: its first attempt spends 1 and dies.
    await row(m, 5 * OWL, id);
    await claimAction(id);
    await spend(m, id, 1);
    await releaseAction(id);
    expect((await m.money()).committed).toBe((4 + 1 + 5) * OWL);
    await claimAction(id);
    await spend(m, id, 2);
    expect(await m.money()).toMatchObject({ spent: 7 * OWL, held: 3 * OWL, committed: (4 + 1 + 5) * OWL });
  });

  it("is attributed to its row through a nested budget that names none", async () => {
    const m = await mandate(20 * OWL);
    const id = await row(m, 5 * OWL);
    await claimAction(id);
    await runWithUsageContext({ jobId: m.jobId }, () =>
      withPassBudget({ microUsd: 5 * OWL, source: "a test", funding: { actionId: id } }, () =>
        withPassBudget({ microUsd: OWL, source: "one decision inside it" }, () => call(1))
      )
    );
    expect((await m.money()).committed).toBe(5 * OWL);
  });

  it("has what it had spent taken from the refund when its mandate closes, once", async () => {
    const m = await mandate(20 * OWL);
    const id = await row(m, 5 * OWL);
    await claimAction(id);
    await spend(m, id, 3);
    expect(await refundUnspentBudget({ id: m.jobId, userId: m.funder, budgetMicroUsd: 20 * OWL })).toBe(17 * OWL);
  });

  it("leaves room for the mandate's own pass that its double count would have refused", async () => {
    const m = await mandate(10 * OWL);
    const id = await row(m, 5 * OWL);
    await claimAction(id);
    await spend(m, id, 3);
    // 5 of 10 owls are committed; counted twice, 3 of them, 8 would be.
    const review = await seedAction({ group: `dbtest:review:${m.grantId}`, kind: "mandate_review", targetRef: m.grantId, costMicroUsd: 4 * OWL });
    await fundGrantSelfActions();
    const placed = await rawQuery(`SELECT 1 FROM action_allocations WHERE action_id = $1 AND grant_id = $2`, [review, m.grantId]);
    expect(placed).toHaveLength(1);
  });
});
