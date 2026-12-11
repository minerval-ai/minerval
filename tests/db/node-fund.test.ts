/**
 * A node's own fund over real SQL (node-fund-service.ts,
 * node-fund-tools.ts; docs/allocation.md, "A node's fund"): money given to a
 * node stays with it and keeps its payer; a pass from the fund starts when
 * none is underway; the Steward keeps part of its pass's budget in it, draws
 * on it, and refunds part or all of it; what a run drawn from it leaves
 * unspent goes back to the fund, not to the payer; a funder takes back their
 * own share; a mandate's share counts against its escrow while it is there.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { ASSESS_GROUP, completeAction } from "../../src/services/action-service.js";
import { commissionNodePass } from "../../src/services/commission-service.js";
import {
  NODE_FUND_GROUP,
  fundNode,
  funderShareMicroUsd,
  nodeFundHistory,
  nodeFundLeftMicroUsd,
  nodeFundState,
  refundNodeFund,
  withdrawFromNodeFund,
} from "../../src/services/node-fund-service.js";
import { executeNodeFundTool, nodeFundNote } from "../../src/llm/tools/node-fund-tools.js";
import { executeFundNode } from "../../src/services/node-fund-service.js";
import { getUsageContext, runWithUsageContext, withPassBudget } from "../../src/llm/usage-context.js";
import { OWL, creditOwls, owlBalance, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

async function standardRow(claimId: string): Promise<string> {
  const [r] = await rawQuery<{ id: string }>(
    `SELECT id FROM actions WHERE exclusion_group = $1 AND variant = 'standard'`,
    [ASSESS_GROUP(claimId)]
  );
  return r!.id;
}

/** A running Steward pass on a fresh node, paid by a person, and a way to call node_fund inside it. */
async function stewardPass(budgetOwls = 4) {
  const node = await seedClaim("funded");
  const user = await seedUser("node-fund payer");
  await creditOwls(user, 20 * OWL);
  const res = await commissionNodePass({
    payer: { kind: "user", userId: user },
    claimId: node,
    budgetMicroUsd: budgetOwls * OWL,
    brief: "Look at this node.",
    commissionedBy: "person",
  });
  if (!res.ok) throw new Error(res.message);
  const actionId = await standardRow(node);
  await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [actionId]);
  const call = (input: Record<string, unknown>) =>
    runWithUsageContext({ claimId: node, agent: "steward" }, () =>
      withPassBudget({ microUsd: budgetOwls * OWL, source: "a commission", funding: { actionId } }, async () => ({
        out: JSON.parse((await executeNodeFundTool("node_fund", input))!),
        ceiling: getUsageContext().passBudget!.microUsd,
      }))
    ).then((r) => r.value);
  return { node, user, actionId, call };
}

describe("a node's fund", () => {
  it("takes a person's money, keeps it with the node, and starts a pass from it", async () => {
    const node = await seedClaim("given to");
    const user = await seedUser("node-fund giver");
    await creditOwls(user, 50 * OWL);
    const res = await fundNode({ nodeId: node, payer: { kind: "user", userId: user }, amountMicroUsd: 30 * OWL, reason: "a reader" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.pass).toBe("commissioned");
    expect(await owlBalance(user)).toBe(20 * OWL);
    // The pass is paid from the fund, and records the fund it came from.
    const [onPass] = await rawQuery<{ user_id: string; commissioned_by: string; fund_group: string; amount: string }>(
      `SELECT user_id, commissioned_by, fund_group, amount_micro_usd::text AS amount FROM action_allocations
        WHERE exclusion_group = $1 AND released_at IS NULL`,
      [ASSESS_GROUP(node)]
    );
    expect(onPass).toMatchObject({ user_id: user, commissioned_by: "node_fund", fund_group: NODE_FUND_GROUP(node) });
    expect(await nodeFundLeftMicroUsd(node)).toBe(30 * OWL - Number(onPass!.amount));
    expect(await funderShareMicroUsd(node, { userId: user })).toBe(30 * OWL - Number(onPass!.amount));

    // More money while the pass is underway goes to the fund, and the inbox is told.
    const again = await fundNode({ nodeId: node, payer: { kind: "user", userId: user }, amountMicroUsd: 5 * OWL, reason: "a reader" });
    expect(again).toMatchObject({ ok: true, pass: "underway" });
    const [m] = await rawQuery<{ trigger: string }>(
      `SELECT trigger FROM node_messages WHERE node_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [node]
    );
    expect(m!.trigger).toBe("node_funded");

    // What the pass leaves unspent goes back to the fund, not to the reader.
    const pass = await standardRow(node);
    await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [pass]);
    const before = await nodeFundLeftMicroUsd(node);
    await completeAction(pass, OWL);
    expect(await nodeFundLeftMicroUsd(node)).toBe(before + Number(onPass!.amount) - OWL);
    expect(await owlBalance(user)).toBe(15 * OWL);
    const kinds = (await nodeFundHistory(node)).map((h) => h.kind);
    expect(kinds).toContain("drawn");
  });

  it("lets the Steward keep part of its pass for the node, draw it back, and refund it", async () => {
    const s = await stewardPass(4);
    expect(await nodeFundNote(s.node)).toContain("fund is empty");
    const balance = await owlBalance(s.user);

    const kept = await s.call({ action: "keep", owls: 3, reason: "For the next pass, when the trial reports." });
    expect(kept.out.success).toBe(true);
    expect(kept.ceiling).toBe(1 * OWL);
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(3 * OWL);
    // The person paid once, for the pass; what is kept is part of it.
    expect(await owlBalance(s.user)).toBe(balance);
    expect(await nodeFundNote(s.node)).toContain("holds 3 owls, from 1 funder");

    const drawn = await s.call({ action: "draw", owls: 1, reason: "An ingest of the registry entry." });
    expect(drawn.out.success).toBe(true);
    expect(drawn.ceiling).toBe(5 * OWL);
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(2 * OWL);
    expect((await nodeFundState(s.node)).outInRunsMicroUsd).toBe(OWL);

    const refunded = await s.call({ action: "refund", owls: 0.5, reason: "More than the node needs." });
    expect(refunded.out.success).toBe(true);
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(1.5 * OWL);
    expect(await owlBalance(s.user)).toBe(balance + 0.5 * OWL);
    expect((await nodeFundHistory(s.node)).map((h) => h.kind)).toContain("refunded");

    // The pass ends having spent little: the drawn owl's unspent part goes
    // back to the fund; the rest of the pass's own money to the person.
    await completeAction(s.actionId, 0);
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(2.5 * OWL);
    expect(await owlBalance(s.user)).toBe(balance + 0.5 * OWL + 1 * OWL);
  });

  it("refuses to keep more than the pass has left", async () => {
    const s = await stewardPass(2);
    const res = await s.call({ action: "keep", owls: 5, reason: "Everything." });
    expect(res.out.success).toBe(false);
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(0);
  });

  it("returns a funder's share when they take it back, and the Steward's full refund to everyone", async () => {
    const node = await seedClaim("two funders");
    const a = await seedUser("funder a");
    const b = await seedUser("funder b");
    await creditOwls(a, 50 * OWL);
    await creditOwls(b, 50 * OWL);
    // A pass already underway, so the money stays whole in the fund.
    const pass = await commissionNodePass({
      payer: { kind: "user", userId: a },
      claimId: node,
      budgetMicroUsd: OWL,
      brief: "Look.",
      commissionedBy: "person",
    });
    expect(pass.ok).toBe(true);
    await fundNode({ nodeId: node, payer: { kind: "user", userId: a }, amountMicroUsd: 10 * OWL, reason: "a reader" });
    await fundNode({ nodeId: node, payer: { kind: "user", userId: b }, amountMicroUsd: 30 * OWL, reason: "a reader" });
    expect(await nodeFundLeftMicroUsd(node)).toBe(40 * OWL);
    expect((await nodeFundState(node)).funders).toBe(2);

    const back = await withdrawFromNodeFund({ nodeId: node, funder: { userId: a } });
    expect(back.returnedMicroUsd).toBe(10 * OWL);
    expect(await nodeFundLeftMicroUsd(node)).toBe(30 * OWL);

    const all = await refundNodeFund({ nodeId: node, amountMicroUsd: null, reason: "Settled; nothing left to do." });
    expect(all).toMatchObject({ ok: true, returnedMicroUsd: 30 * OWL, leftMicroUsd: 0 });
    expect(await owlBalance(b)).toBe(50 * OWL);
  });

  it("counts a mandate's money in the fund against its escrow until it is taken back", async () => {
    const node = await seedClaim("mandate funds it");
    const funder = await seedUser("mandate funder");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50 * OWL });
    const committed = async () =>
      Number(
        (
          await rawQuery<{ c: string }>(
            `SELECT COALESCE(SUM(amount_micro_usd - spent_micro_usd), 0)::text AS c FROM minerval_whole.allocation_money
              WHERE grant_id = $1 AND released_at IS NULL`,
            [grantId]
          )
        )[0]!.c
      );
    const out = JSON.parse(await executeFundNode(grantId, { node_id: node, owls: 12, note: "The mission turns on it." }));
    expect(out.ok).toBe(true);
    expect(await committed()).toBe(12 * OWL);
    const back = JSON.parse(await executeFundNode(grantId, { node_id: node, take_back: true, note: "Mission changed." }));
    expect(back.ok).toBe(true);
    expect(back.returned_owls).toBeGreaterThan(0);
    // What stays committed is only the pass from the fund that is underway.
    const [onPass] = await rawQuery<{ amount: string }>(
      `SELECT amount_micro_usd::text AS amount FROM action_allocations WHERE exclusion_group = $1 AND released_at IS NULL`,
      [ASSESS_GROUP(node)]
    );
    expect(await committed()).toBe(Number(onPass!.amount));
    expect(await nodeFundLeftMicroUsd(node)).toBe(0);
  });
});
