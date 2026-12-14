/**
 * A lookout's delegated budget (docs/allocation.md, "A lookout's budget").
 *
 * Whoever posts a lookout, a mandate's Grantmaker or a node's Steward, may
 * put a defined sum in its charge, with guidance in words on how to spend
 * it. The money is moved out of the poster's own (the mandate's escrow,
 * where it still counts as committed, or the node's fund) onto
 * LOOKOUT_BUDGET_GROUP(lookout): allocations with no ledger row, as a
 * node's fund is kept, so the money keeps its payer.
 *
 *  - Each run of the lookout draws the whole budget onto its own ledger
 *    row (fundLookoutRuns, lookout-service.ts), and works to it as any
 *    agent works to its run's budget: its own model calls, what it
 *    commissions and any paid tool it calls are paid from it (run-funding.ts).
 *    What the run leaves unspent comes back to the budget when it settles
 *    (returnUnspentToLookoutBudget, from the settlement), down the chain of
 *    work it commissioned.
 *  - The lookout may give back what it judges it will not need
 *    (return_budget), and its poster may lower or refund it (update_lookout);
 *    either way it goes back where it came from: to the node's fund it was
 *    drawn from, or to the mandate's escrow. A retired lookout's budget, or
 *    one whose node or mandate has gone, goes back on the executor's tick
 *    (settleIdleLookoutBudgets).
 *  - A lookout with no budget, or too little for a run, is still paid for
 *    by its poster run by run, as before budgets were delegated, for its
 *    watch alone: such a run commissions nothing (RunFunding.ownWorkOnly).
 */
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { workLabelFor } from "../labels.js";
import { runAtLabel } from "../llm/usage-context.js";
import { LOOKOUT_BUDGET_GROUP, NODE_FUND_GROUP, nodeOfFundGroup } from "./node-fund-group.js";
import { microUsdToOwls } from "./owl.js";

/** The commissioned_by of a lookout budget's own rows. */
export const LOOKOUT_BUDGET_COMMISSIONER = "lookout_budget";
/** The commissioned_by of the released rows that record money given back from it. */
export const LOOKOUT_BUDGET_REFUND = "lookout_budget_refund";

export { LOOKOUT_BUDGET_GROUP };

const owls = (micro: number) => microUsdToOwls(Math.max(0, micro));

interface LookoutOwner {
  id: string;
  grant_id: string | null;
  node_id: string | null;
  status: string;
  sensitivity_label: string;
  title: string;
}

async function lookoutOwner(lookoutId: string, q: Pick<TxQuery, "query"> | null = null): Promise<LookoutOwner | null> {
  const sql = `SELECT id, grant_id, node_id, status, sensitivity_label, title FROM lookouts WHERE id = $1`;
  const rows = q ? await q.query<LookoutOwner>(sql, [lookoutId]) : await rawQuery<LookoutOwner>(sql, [lookoutId]);
  return rows[0] ?? null;
}

/** The node's fund a node's lookout's money comes from and goes back to; null for a mandate's. */
export function posterFundGroup(l: { node_id: string | null; sensitivity_label: string }): string | null {
  return l.node_id ? NODE_FUND_GROUP(l.node_id, workLabelFor(l.sensitivity_label)) : null;
}

const LIVE_HELD_SQL = `
  FROM minerval_whole.allocation_money al
 WHERE al.exclusion_group = $1 AND al.action_id IS NULL
   AND al.released_at IS NULL
   AND al.spent_micro_usd < al.amount_micro_usd
   AND (al.grant_id IS NULL
        OR EXISTS (SELECT 1 FROM grants g WHERE g.id = al.grant_id AND g.status = 'active'))`;

export interface LookoutBudgetState {
  /** Held on the budget now, ready for the next run. */
  heldMicroUsd: number;
  /** Drawn onto runs and the work they commissioned that has not settled yet; what they leave comes back. */
  outMicroUsd: number;
}

/** What a lookout's budget holds, and what of it is out with runs that have not settled. */
export async function lookoutBudgetState(lookoutId: string, q: Pick<TxQuery, "query"> | null = null): Promise<LookoutBudgetState> {
  const group = LOOKOUT_BUDGET_GROUP(lookoutId);
  const sql =
    `SELECT COALESCE((SELECT SUM(al.amount_micro_usd - al.spent_micro_usd) ${LIVE_HELD_SQL}), 0)::bigint AS held,
            COALESCE((SELECT SUM(al.amount_micro_usd - al.spent_micro_usd)
                        FROM minerval_whole.allocation_money al
                       WHERE al.fund_group = $1 AND al.released_at IS NULL
                         AND al.spent_micro_usd < al.amount_micro_usd), 0)::bigint AS out`;
  const rows = q
    ? await q.query<{ held: number; out: number }>(sql, [group])
    : await rawQuery<{ held: number; out: number }>(sql, [group]);
  return { heldMicroUsd: Number(rows[0]?.held ?? 0), outMicroUsd: Number(rows[0]?.out ?? 0) };
}

/** The budget's running state in a sentence, as the lookout and its poster are told it. */
export function lookoutBudgetSentence(s: LookoutBudgetState): string {
  return (
    `The budget holds ${owls(s.heldMicroUsd)} owls` +
    (s.outMicroUsd > 0 ? `, and ${owls(s.outMicroUsd)} more is out with runs and work that have not settled yet` : "") +
    `.`
  );
}

export type BudgetResult =
  | { ok: true; movedMicroUsd: number; state: LookoutBudgetState; /** Of it, what came off the run's own money (giveBackFromRun). */ fromRunMicroUsd?: number }
  | { ok: false; code: string; message: string };

/**
 * Put `amountMicroUsd` more of the poster's money in the lookout's charge:
 * from the mandate's escrow (within its pace, as any of its commissions) or
 * from the node's fund. At the lookout's label.
 */
export async function addToLookoutBudget(input: { lookoutId: string; amountMicroUsd: number; reason: string }): Promise<BudgetResult> {
  const amount = Math.round(input.amountMicroUsd);
  if (!(amount > 0)) return { ok: false, code: "BAD_AMOUNT", message: "An amount above zero is needed." };
  const l = await lookoutOwner(input.lookoutId);
  if (!l) return { ok: false, code: "NOT_FOUND", message: "No lookout has that id." };
  if (l.status === "retired") return { ok: false, code: "RETIRED", message: "The lookout is retired; nothing was put in its charge." };
  const { placeCommission } = await import("./commission-service.js");
  const fund = posterFundGroup(l);
  const placed = await runAtLabel(l.sensitivity_label, `lookout ${l.id}`, () =>
    placeCommission({
      group: LOOKOUT_BUDGET_GROUP(l.id),
      actionId: null,
      claimId: l.node_id,
      payer: fund ? { kind: "node_fund", group: fund } : { kind: "grant", grantId: l.grant_id! },
      budget: amount,
      commissionedBy: LOOKOUT_BUDGET_COMMISSIONER,
      brief: null,
      reason: input.reason,
      lookoutId: l.id,
    })
  );
  if (!placed.ok) return { ok: false, code: placed.code, message: placed.message };
  return { ok: true, movedMicroUsd: amount, state: await lookoutBudgetState(l.id) };
}

/**
 * Give back `amountMicroUsd` (all of it, when null) of what the budget holds
 * to where it came from, pro rata across its rows: money drawn from a
 * node's fund goes back to that fund, while the node is active and the
 * mandate or person behind it still counts there; any other goes back to
 * its payer (a mandate's simply stops counting against its escrow; a
 * person's owls go back to their balance). Money out with runs is not held
 * and comes back to the budget as they settle.
 */
export async function refundLookoutBudget(input: { lookoutId: string; amountMicroUsd: number | null; reason: string }): Promise<BudgetResult> {
  if (input.amountMicroUsd !== null && !(input.amountMicroUsd > 0)) {
    return { ok: false, code: "BAD_AMOUNT", message: "An amount above zero is needed, or none to give back all of it." };
  }
  const l = await lookoutOwner(input.lookoutId);
  if (!l) return { ok: false, code: "NOT_FOUND", message: "No lookout has that id." };
  const moved = await withTransaction((tx) => giveBack(tx, l, input.amountMicroUsd, input.reason));
  return { ok: true, movedMicroUsd: moved, state: await lookoutBudgetState(l.id) };
}

async function giveBack(tx: TxQuery, l: LookoutOwner, amountMicroUsd: number | null, reason: string): Promise<number> {
  const rows = await tx.query<{
    id: string; grant_id: string | null; user_id: string | null; claim_id: string | null; fund_group: string | null;
    created_at: Date; unspent: number;
  }>(
    `SELECT al.id, al.grant_id, al.user_id, al.claim_id, al.fund_group, al.created_at,
            (al.amount_micro_usd - al.spent_micro_usd)::bigint AS unspent
       FROM minerval_whole.allocation_money al
      WHERE al.exclusion_group = $1 AND al.action_id IS NULL AND al.released_at IS NULL
        AND al.spent_micro_usd < al.amount_micro_usd
      ORDER BY al.created_at
      FOR UPDATE OF al`,
    [LOOKOUT_BUDGET_GROUP(l.id)]
  );
  const total = rows.reduce((s, r) => s + Number(r.unspent), 0);
  const toReturn = amountMicroUsd === null ? total : Math.min(total, Math.round(amountMicroUsd));
  if (toReturn <= 0) return 0;
  let returned = 0;
  for (const [i, r] of rows.entries()) {
    const unspent = Number(r.unspent);
    const share = i === rows.length - 1 ? toReturn - returned : Math.floor((toReturn * unspent) / total);
    const take = Math.min(unspent, Math.max(0, share));
    if (take <= 0) continue;
    if (take === unspent) {
      await tx.query(`UPDATE minerval_whole.allocation_money SET released_at = now() WHERE id = $1`, [r.id]);
    } else {
      await tx.query(`UPDATE minerval_whole.allocation_money SET amount_micro_usd = amount_micro_usd - $2 WHERE id = $1`, [r.id, take]);
    }
    // The part given back, on the budget's record: a released row with the reason.
    await tx.query(
      `INSERT INTO action_allocations
         (exclusion_group, action_id, claim_id, grant_id, user_id, amount_micro_usd, spent_micro_usd,
          commissioned_by, reason, sensitivity_label, released_at, lookout_id)
       VALUES ($1, NULL, $2, $3, $4, $5, 0, $6, $7, $8, now(), $9)`,
      [LOOKOUT_BUDGET_GROUP(l.id), r.claim_id, r.grant_id, r.user_id, take, LOOKOUT_BUDGET_REFUND, reason, l.sensitivity_label, l.id]
    );
    const { returnUnspentToNodeFund } = await import("./node-fund-service.js");
    const toFund = r.fund_group && nodeOfFundGroup(r.fund_group)
      ? await returnUnspentToNodeFund(tx, { fund_group: r.fund_group, grant_id: r.grant_id, user_id: r.user_id, unspent: take, created_at: r.created_at })
      : false;
    if (!toFund && r.user_id) {
      await tx.query(
        `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, claim_id, idempotency_key)
         VALUES ($1, $2, 'refund', $3, $4)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [r.user_id, take, r.claim_id, `lookout-budget:${r.id}:${Date.now()}:${i}`]
      );
    }
    returned += take;
  }
  return returned;
}

/**
 * Inside the settlement of a run (settleGroupMoney): money drawn from a
 * lookout's budget that the run, or work it commissioned, did not spend goes
 * back to the budget, keeping its payer and the time it was first placed,
 * while the lookout is not retired and its poster is active. Otherwise it
 * goes back where the budget's money came from: a node lookout's to the
 * node's fund, a mandate lookout's to its payer (returns false, so the
 * caller refunds it). True when it went back.
 */
export async function returnUnspentToLookoutBudget(
  tx: TxQuery,
  lookoutId: string,
  r: { grant_id: string | null; user_id: string | null; unspent: number; created_at: Date }
): Promise<boolean> {
  const l = await lookoutOwner(lookoutId, tx);
  if (!l) return false;
  if (r.grant_id) {
    const [active] = await tx.query(`SELECT 1 FROM grants WHERE id = $1 AND status = 'active'`, [r.grant_id]);
    if (!active) return false;
  }
  const fund = posterFundGroup(l);
  const [posterActive] = l.node_id
    ? await tx.query(`SELECT 1 FROM claims WHERE id = $1 AND state = 'active'`, [l.node_id])
    : await tx.query(`SELECT 1 FROM grants WHERE id = $1 AND status = 'active'`, [l.grant_id]);
  if (l.status === "retired" || !posterActive) {
    if (!fund || !posterActive) return false;
    const { returnUnspentToNodeFund } = await import("./node-fund-service.js");
    return returnUnspentToNodeFund(tx, { fund_group: fund, ...r });
  }
  await tx.query(
    `INSERT INTO action_allocations
       (exclusion_group, action_id, claim_id, grant_id, user_id, amount_micro_usd,
        commissioned_by, reason, sensitivity_label, created_at, fund_group, lookout_id)
     VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (grant_id, exclusion_group, (COALESCE(action_id::text, '')), (COALESCE(fund_group, '')))
       WHERE released_at IS NULL AND grant_id IS NOT NULL AND spent_micro_usd < amount_micro_usd
     DO UPDATE SET amount_micro_usd = action_allocations.amount_micro_usd + EXCLUDED.amount_micro_usd`,
    [LOOKOUT_BUDGET_GROUP(l.id), l.node_id, r.grant_id, r.user_id, Number(r.unspent), LOOKOUT_BUDGET_COMMISSIONER,
     "Unspent by a run it paid for, back in the lookout's budget.", l.sensitivity_label, r.created_at, fund, l.id]
  );
  return true;
}

/**
 * On the executor's tick: the budget of a lookout that is retired, or whose
 * node or mandate is no longer active, goes back where it came from.
 * Returns how many budgets were settled.
 */
export async function settleIdleLookoutBudgets(): Promise<number> {
  const idle = await rawQuery<{ id: string }>(
    `SELECT DISTINCT l.id
       FROM minerval_whole.allocation_money al
       JOIN lookouts l ON al.exclusion_group = 'lookout-budget:' || l.id::text
       LEFT JOIN grants g ON g.id = l.grant_id
       LEFT JOIN claims n ON n.id = l.node_id
      WHERE al.action_id IS NULL AND al.released_at IS NULL AND al.spent_micro_usd < al.amount_micro_usd
        AND (l.status = 'retired' OR COALESCE(g.status = 'active', n.state = 'active', false) = false)
      LIMIT 100`
  );
  let settled = 0;
  for (const { id } of idle) {
    const l = await lookoutOwner(id);
    if (!l) continue;
    await withTransaction((tx) =>
      giveBack(tx, l, null, l.status === "retired" ? "The lookout was retired." : "Whoever posted the lookout is no longer active.")
    );
    settled++;
  }
  return settled;
}

/**
 * Set the budget in a lookout's charge to `totalMicroUsd`, counting what is
 * out with runs that have not settled: more is moved from the poster's
 * money, less is given back from what the budget holds (what is out with
 * runs cannot be, until they settle). For post_lookout and update_lookout.
 */
export async function setLookoutBudget(input: { lookoutId: string; totalMicroUsd: number; reason: string }): Promise<
  BudgetResult & { note: string }
> {
  const target = Math.round(input.totalMicroUsd);
  if (!(target >= 0) || !Number.isFinite(target)) {
    return { ok: false, code: "BAD_AMOUNT", message: "budget_owls must be 0 or more.", note: "" };
  }
  const now = await lookoutBudgetState(input.lookoutId);
  const current = now.heldMicroUsd + now.outMicroUsd;
  if (target > current) {
    const res = await addToLookoutBudget({ lookoutId: input.lookoutId, amountMicroUsd: target - current, reason: input.reason });
    return res.ok
      ? { ...res, note: `Put ${owls(res.movedMicroUsd)} owls more in the lookout's charge. ${lookoutBudgetSentence(res.state)}` }
      : { ...res, note: "" };
  }
  if (target < current) {
    const res = await refundLookoutBudget({ lookoutId: input.lookoutId, amountMicroUsd: current - target, reason: input.reason });
    if (!res.ok) return { ...res, note: "" };
    const short = current - target - res.movedMicroUsd;
    return {
      ...res,
      note:
        `Gave back ${owls(res.movedMicroUsd)} owls from the lookout's budget.` +
        (short > 0 ? ` ${owls(short)} owls more is out with runs that have not settled; it comes back to the budget as they do.` : "") +
        ` ${lookoutBudgetSentence(res.state)}`,
    };
  }
  return { ok: true, movedMicroUsd: 0, state: now, note: lookoutBudgetSentence(now) };
}

/**
 * The lookout's own give-back, from inside a run that drew its budget: up to
 * `amountMicroUsd` (what the run has left, at most) comes off the run's
 * money drawn from the budget and goes back where the budget's money came
 * from, as refundLookoutBudget sends it, and then from what the budget still
 * holds. The caller lowers the run's ceiling by what moved (debitRunBudget).
 */
export async function giveBackFromRun(input: {
  lookoutId: string;
  actionId: string;
  amountMicroUsd: number;
  reason: string;
  /** What the run has left to spend: no more than this comes off its money. */
  runLeftMicroUsd: number;
}): Promise<BudgetResult> {
  const l = await lookoutOwner(input.lookoutId);
  if (!l) return { ok: false, code: "NOT_FOUND", message: "No lookout has that id." };
  let want = Math.round(input.amountMicroUsd);
  let runRoom = Math.max(0, Math.round(input.runLeftMicroUsd));
  if (!(want > 0)) return { ok: false, code: "BAD_AMOUNT", message: "An amount above zero is needed." };
  const moved = await withTransaction(async (tx) => {
    const rows = await tx.query<{
      id: string; grant_id: string | null; user_id: string | null; claim_id: string | null; created_at: Date; unspent: number;
    }>(
      `SELECT al.id, al.grant_id, al.user_id, al.claim_id, al.created_at,
              (al.amount_micro_usd - al.spent_micro_usd)::bigint AS unspent
         FROM minerval_whole.allocation_money al JOIN actions a ON a.id = $1
        WHERE al.exclusion_group = a.exclusion_group AND al.action_id = a.id
          AND al.released_at IS NULL AND al.fund_group = $2
          AND al.spent_micro_usd < al.amount_micro_usd
        ORDER BY al.created_at
        FOR UPDATE OF al`,
      [input.actionId, LOOKOUT_BUDGET_GROUP(l.id)]
    );
    const fund = posterFundGroup(l);
    let done = 0;
    for (const r of rows) {
      if (want <= 0 || runRoom <= 0) break;
      const take = Math.min(want, runRoom, Number(r.unspent));
      if (take <= 0) continue;
      await tx.query(`UPDATE minerval_whole.allocation_money SET amount_micro_usd = amount_micro_usd - $2 WHERE id = $1`, [r.id, take]);
      await tx.query(
        `INSERT INTO action_allocations
           (exclusion_group, action_id, claim_id, grant_id, user_id, amount_micro_usd, spent_micro_usd,
            commissioned_by, reason, sensitivity_label, released_at, lookout_id)
         VALUES ($1, NULL, $2, $3, $4, $5, 0, $6, $7, $8, now(), $9)`,
        [LOOKOUT_BUDGET_GROUP(l.id), r.claim_id, r.grant_id, r.user_id, take, LOOKOUT_BUDGET_REFUND, input.reason, l.sensitivity_label, l.id]
      );
      const { returnUnspentToNodeFund } = await import("./node-fund-service.js");
      const toFund = fund
        ? await returnUnspentToNodeFund(tx, { fund_group: fund, grant_id: r.grant_id, user_id: r.user_id, unspent: take, created_at: r.created_at })
        : false;
      if (!toFund && r.user_id) {
        await tx.query(
          `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, claim_id, idempotency_key)
           VALUES ($1, $2, 'refund', $3, $4)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [r.user_id, take, r.claim_id, `lookout-budget-run:${r.id}:${Date.now()}`]
        );
      }
      want -= take;
      runRoom -= take;
      done += take;
    }
    return { fromRun: done, held: want > 0 ? await giveBack(tx, l, want, input.reason) : 0 };
  });
  return {
    ok: true,
    movedMicroUsd: moved.fromRun + moved.held,
    fromRunMicroUsd: moved.fromRun,
    state: await lookoutBudgetState(l.id),
  };
}
