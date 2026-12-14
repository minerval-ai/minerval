/**
 * A node's own fund (docs/allocation.md, "A node's fund").
 *
 * Money given to a node stays with the node, and its Steward decides what
 * it buys: a pass on this node or another, research, an ingest, the work on
 * a request, a formal statement and attempts to prove it, a lookout, an eval
 * or experiment session. It decides too what to keep for later passes and
 * what to refund, as a mandate's Grantmaker does with a mandate's money
 * (§VI.3). The Steward is not told who funded it (invariant 6d).
 *
 *  - The fund is allocations on NODE_FUND_GROUP(node), one per label, with
 *    no ledger row, so nothing runs on it and nothing counts it as cover.
 *    The money keeps its payer: a mandate's escrow counts what it put in as
 *    committed until it is spent or comes back, and a person's owls have
 *    left their balance.
 *  - Anyone may add to it: a person (`POST /claims/:id/fund`), a mandate's
 *    Grantmaker (fund_node), or the node's Steward, keeping part of the
 *    budget of the pass it is running (keepForNode). Money added from
 *    outside starts a pass from the fund when none is underway, so the
 *    Steward hears of it.
 *  - The Steward draws on it onto the pass it is running (drawOntoRun); from
 *    there it pays for whatever the pass commissions. The node's lookouts
 *    are paid from it: the budget the Steward puts in a lookout's charge
 *    (lookout-budget-service.ts), and the runs of a lookout with none, run by
 *    run (lookout-service.ts, fundLookoutRuns). Money drawn records
 *    the fund (action_allocations.fund_group), and what the runs it paid
 *    for leave unspent goes back to the fund (returnUnspentToNodeFund, from
 *    the settlement), down the chain of runs.
 *  - The Steward refunds what it judges the node no longer needs
 *    (refundNodeFund), pro rata to everyone with money in it. A funder may
 *    take back their own share at any time (withdrawFromNodeFund), as any
 *    funder of a mandate may.
 *  - A mandate's share stops counting once the mandate is no longer active.
 *    A node that leaves the graph hands its fund to the node it was merged
 *    into, or returns it to its funders (settleOrphanNodeFunds).
 */
import { randomUUID } from "node:crypto";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { baseLabel } from "../labels.js";
import { currentLabel } from "../llm/usage-context.js";
import { lookoutOfBudgetGroup, NODE_FUND_GROUP, NODE_FUND_PREFIX, nodeOfFundGroup } from "./node-fund-group.js";
import { commissionNodePass, liveNodeCommission, placeCommission, type CommissionPayer } from "./commission-service.js";
import { capMicroUsd, microUsdToOwls } from "./owl.js";

export { NODE_FUND_GROUP, NODE_FUND_PREFIX, nodeOfFundGroup };

/** The commissioned_by of a fund's own rows: money put in by a person or a mandate, or kept by the Steward. */
export const NODE_FUND_COMMISSIONER = "node_fund";

/** The commissioned_by of the released rows that record a refund or a withdrawal. */
export const NODE_FUND_REFUND = "node_fund_refund";

const owls = (micro: number) => microUsdToOwls(Math.max(0, micro));

/** The label a fund group is at. */
function labelOfGroup(group: string): string {
  const at = group.indexOf(" @");
  return at === -1 ? baseLabel() : group.slice(at + 2);
}

const LIVE_ROWS_SQL = `
  FROM minerval_whole.allocation_money al
 WHERE al.exclusion_group = $1 AND al.action_id IS NULL
   AND al.released_at IS NULL
   AND al.spent_micro_usd < al.amount_micro_usd
   AND (al.grant_id IS NULL
        OR EXISTS (SELECT 1 FROM grants g WHERE g.id = al.grant_id AND g.status = 'active'))`;

/** What a node's fund holds at a label (the current one by default), in micro-USD. */
export async function nodeFundLeftMicroUsd(nodeId: string, label?: string, q: Pick<TxQuery, "query"> | null = null): Promise<number> {
  return fundGroupLeftMicroUsd(NODE_FUND_GROUP(nodeId, label), q);
}

/** What the node's fund kept on `group` holds, in micro-USD (a node's lookout names its fund by group). */
export async function fundGroupLeftMicroUsd(group: string, q: Pick<TxQuery, "query"> | null = null): Promise<number> {
  const sql = `SELECT COALESCE(SUM(al.amount_micro_usd - al.spent_micro_usd), 0)::bigint AS left ${LIVE_ROWS_SQL}`;
  const rows = q ? await q.query<{ left: number }>(sql, [group]) : await rawQuery<{ left: number }>(sql, [group]);
  return Number(rows[0]?.left ?? 0);
}

export interface NodeFundState {
  leftMicroUsd: number;
  /** How many funders' money is in it: a count, never who. */
  funders: number;
  /** Money drawn from it that runs still hold, which comes back as far as they leave it unspent. */
  outInRunsMicroUsd: number;
}

/** The fund as its Steward and the node's page see it. */
export async function nodeFundState(nodeId: string, label?: string): Promise<NodeFundState> {
  const group = NODE_FUND_GROUP(nodeId, label);
  const [row] = await rawQuery<{ left: number; funders: number }>(
    `SELECT COALESCE(SUM(al.amount_micro_usd - al.spent_micro_usd), 0)::bigint AS left,
            COUNT(DISTINCT COALESCE(al.grant_id::text, al.user_id::text))::int AS funders
       ${LIVE_ROWS_SQL}`,
    [group]
  );
  const [out] = await rawQuery<{ out: number }>(
    `SELECT COALESCE(SUM(al.amount_micro_usd - al.spent_micro_usd), 0)::bigint AS out
       FROM minerval_whole.allocation_money al
      WHERE al.fund_group = $1 AND al.released_at IS NULL AND al.spent_micro_usd < al.amount_micro_usd`,
    [group]
  );
  return {
    leftMicroUsd: Number(row?.left ?? 0),
    funders: Number(row?.funders ?? 0),
    outInRunsMicroUsd: Number(out?.out ?? 0),
  };
}

type FundResult = { ok: true; leftMicroUsd: number } | { ok: false; code: string; message: string };

async function activeNode(nodeId: string): Promise<boolean> {
  const [n] = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = $1 AND state = 'active'`, [nodeId]);
  return Boolean(n);
}

/**
 * Put money into a node's fund. The payer is a person, a mandate, or the
 * run of the node's Steward keeping part of its budget (whose caller lowers
 * the run's ceiling by what moved, debitRunBudget).
 */
export async function addToNodeFund(input: {
  nodeId: string;
  payer: CommissionPayer;
  amountMicroUsd: number;
  reason: string;
}): Promise<FundResult> {
  const amount = Math.round(input.amountMicroUsd);
  if (!(amount > 0)) return { ok: false, code: "BAD_AMOUNT", message: "An amount above zero is needed." };
  if (input.payer.kind === "node_fund") {
    return { ok: false, code: "PAYER", message: "A node's fund is not paid from another fund." };
  }
  if (!(await activeNode(input.nodeId))) {
    const { mergedAliasRefusal } = await import("./claim-alias-service.js");
    const merged = await mergedAliasRefusal(input.nodeId);
    return { ok: false, code: "NOT_FOUND", message: merged?.message ?? "No active node has that id." };
  }
  // A mirrored node at its own label is the public graph's to work on
  // (mirrored-node-service.ts): a fund there could buy no pass on it.
  const { publicGraphJudges, publicWorkMessageForAgent } = await import("./mirrored-node-service.js");
  if (await publicGraphJudges(input.nodeId)) {
    return { ok: false, code: "PUBLIC_GRAPH_NODE", message: publicWorkMessageForAgent() };
  }
  const placed = await placeCommission({
    group: NODE_FUND_GROUP(input.nodeId),
    actionId: null,
    claimId: input.nodeId,
    payer: input.payer,
    budget: amount,
    commissionedBy: NODE_FUND_COMMISSIONER,
    brief: null,
    reason: input.reason,
  });
  if (!placed.ok) return { ok: false, code: placed.code, message: placed.message };
  return { ok: true, leftMicroUsd: await nodeFundLeftMicroUsd(input.nodeId) };
}

/**
 * Money given to a node from outside, by a person or a mandate: into the
 * fund, and a pass from the fund at the paid-assessment figure (or what the
 * fund holds, if less) when the node has none underway, so its Steward
 * hears of it and decides what the money is for. When a pass is underway
 * the node's inbox is told instead, for the pass that reads it.
 */
export async function fundNode(input: {
  nodeId: string;
  payer: { kind: "user"; userId: string } | { kind: "grant"; grantId: string };
  amountMicroUsd: number;
  /** For the record: who added it, in words ('a reader', 'a mandate'). Never shown to the Steward. */
  reason: string;
}): Promise<
  | { ok: true; leftMicroUsd: number; pass: "commissioned" | "underway"; passBudgetMicroUsd: number }
  | { ok: false; code: string; message: string }
> {
  const added = await addToNodeFund({ ...input });
  if (!added.ok) return added;
  const brief =
    `${owls(Math.round(input.amountMicroUsd))} owls were added to this node's fund, which now holds ` +
    `${owls(added.leftMicroUsd)} owls. They are this node's, for whatever would best improve what the graph ` +
    `knows about it, now or in later passes ("This node's fund", in your instructions).`;
  const live = await liveNodeCommission(input.nodeId);
  if (live) {
    const { postMessage } = await import("./inbox-service.js");
    await postMessage({ nodeId: input.nodeId, trigger: "node_funded", sender: { kind: "system" }, body: brief });
    return { ok: true, leftMicroUsd: added.leftMicroUsd, pass: "underway", passBudgetMicroUsd: 0 };
  }
  const passBudget = Math.min(capMicroUsd("assessment"), added.leftMicroUsd);
  const res = await commissionNodePass({
    payer: { kind: "node_fund", group: NODE_FUND_GROUP(input.nodeId) },
    claimId: input.nodeId,
    budgetMicroUsd: passBudget,
    brief,
    reason: "A pass from the node's fund, to decide what the money added to it is for.",
    commissionedBy: NODE_FUND_COMMISSIONER,
    message: { trigger: "node_funded", sender: { kind: "system" } },
  });
  const left = await nodeFundLeftMicroUsd(input.nodeId);
  if (!res.ok) return { ok: true, leftMicroUsd: left, pass: "underway", passBudgetMicroUsd: 0 };
  return {
    ok: true,
    leftMicroUsd: left,
    pass: res.status === "commissioned" ? "commissioned" : "underway",
    passBudgetMicroUsd: res.status === "commissioned" ? passBudget : 0,
  };
}

/**
 * Draw money from a node's fund onto the run in hand (the Steward's pass on
 * the node, `actionId`). The caller raises the run's ceiling by what moved
 * (creditRunBudget). What the run, and anything it pays for with this
 * money, leaves unspent comes back to the fund.
 */
export async function drawOntoRun(input: {
  nodeId: string;
  actionId: string;
  amountMicroUsd: number;
  reason: string;
}): Promise<FundResult> {
  const amount = Math.round(input.amountMicroUsd);
  if (!(amount > 0)) return { ok: false, code: "BAD_AMOUNT", message: "An amount above zero is needed." };
  const [row] = await rawQuery<{ g: string }>(`SELECT exclusion_group AS g FROM actions WHERE id = $1`, [input.actionId]);
  if (!row) return { ok: false, code: "NOT_FOUND", message: "This run is not on the ledger, so there is nothing to draw onto." };
  const placed = await placeCommission({
    group: row.g,
    actionId: input.actionId,
    claimId: input.nodeId,
    payer: { kind: "node_fund", group: NODE_FUND_GROUP(input.nodeId) },
    budget: amount,
    commissionedBy: NODE_FUND_COMMISSIONER,
    brief: null,
    reason: input.reason,
  });
  if (!placed.ok) return { ok: false, code: placed.code, message: placed.message };
  return { ok: true, leftMicroUsd: await nodeFundLeftMicroUsd(input.nodeId) };
}

/**
 * Take `amountMicroUsd` (all, when null) out of the given rows of a fund and
 * return it to whoever put it in: a person's owls to their balance, a
 * mandate's simply stop counting against its escrow. Each part returned is
 * recorded as a released row of its own with the reason, so the fund's
 * history shows it. Pro rata across the rows given. Returns what went back.
 */
async function returnFromRows(
  tx: TxQuery,
  rows: Array<{ id: string; grant_id: string | null; user_id: string | null; claim_id: string | null; exclusion_group: string; unspent: number }>,
  amountMicroUsd: number | null,
  reason: string
): Promise<number> {
  const total = rows.reduce((s, r) => s + Number(r.unspent), 0);
  const toReturn = amountMicroUsd === null ? total : Math.min(total, Math.round(amountMicroUsd));
  if (toReturn <= 0) return 0;
  let returned = 0;
  const key = randomUUID();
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
    // The part returned, on the record: a released row with the reason.
    await tx.query(
      `INSERT INTO action_allocations
         (exclusion_group, action_id, claim_id, grant_id, user_id, amount_micro_usd, spent_micro_usd,
          commissioned_by, reason, sensitivity_label, released_at)
       VALUES ($1, NULL, $2, $3, $4, $5, 0, $6, $7, $8, now())`,
      [r.exclusion_group, r.claim_id, r.grant_id, r.user_id, take, NODE_FUND_REFUND, reason, labelOfGroup(r.exclusion_group)]
    );
    if (r.user_id) {
      await tx.query(
        `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, claim_id, idempotency_key)
         VALUES ($1, $2, 'refund', $3, $4)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [r.user_id, take, r.claim_id, `node-fund:${key}:${r.id}`]
      );
    }
    returned += take;
  }
  return returned;
}

async function lockedFundRows(tx: TxQuery, group: string, funder?: { userId?: string; grantId?: string }) {
  return tx.query<{
    id: string; grant_id: string | null; user_id: string | null; claim_id: string | null; exclusion_group: string; unspent: number;
    created_at: Date;
  }>(
    `SELECT al.id, al.grant_id, al.user_id, al.claim_id, al.exclusion_group, al.created_at,
            (al.amount_micro_usd - al.spent_micro_usd)::bigint AS unspent
       FROM minerval_whole.allocation_money al
      WHERE al.exclusion_group = $1 AND al.action_id IS NULL AND al.released_at IS NULL
        AND al.spent_micro_usd < al.amount_micro_usd
        ${funder?.userId ? "AND al.user_id = $2" : funder?.grantId ? "AND al.grant_id = $2" : ""}
      ORDER BY al.created_at
      FOR UPDATE OF al`,
    funder?.userId ? [group, funder.userId] : funder?.grantId ? [group, funder.grantId] : [group]
  );
}

/**
 * The Steward's refund: part or all of what the fund holds goes back to
 * everyone with money in it, pro rata. A closed mandate's share, which the
 * fund no longer counts, is returned whole with any refund.
 */
export async function refundNodeFund(input: { nodeId: string; amountMicroUsd: number | null; reason: string }): Promise<
  { ok: true; returnedMicroUsd: number; leftMicroUsd: number } | { ok: false; code: string; message: string }
> {
  if (input.amountMicroUsd !== null && !(input.amountMicroUsd > 0)) {
    return { ok: false, code: "BAD_AMOUNT", message: "An amount above zero is needed, or none to refund all of it." };
  }
  const group = NODE_FUND_GROUP(input.nodeId);
  const returned = await withTransaction(async (tx) => {
    const rows = await lockedFundRows(tx, group);
    const [closed, open] = await partitionClosedMandates(tx, rows);
    await returnFromRows(tx, closed, null, "The mandate that put it up has closed.");
    return returnFromRows(tx, open, input.amountMicroUsd, input.reason);
  });
  return { ok: true, returnedMicroUsd: returned, leftMicroUsd: await nodeFundLeftMicroUsd(input.nodeId) };
}

async function partitionClosedMandates<T extends { grant_id: string | null }>(tx: TxQuery, rows: T[]): Promise<[T[], T[]]> {
  const grants = [...new Set(rows.map((r) => r.grant_id).filter((g): g is string => Boolean(g)))];
  if (grants.length === 0) return [[], rows];
  const active = new Set(
    (await tx.query<{ id: string }>(`SELECT id FROM grants WHERE id = ANY($1::uuid[]) AND status = 'active'`, [grants])).map((g) => g.id)
  );
  return [rows.filter((r) => r.grant_id && !active.has(r.grant_id)), rows.filter((r) => !r.grant_id || active.has(r.grant_id))];
}

/**
 * A funder takes back their own share of a node's fund: what they put in and
 * the fund still holds. Money already drawn onto runs is not in the fund; it
 * returns there as far as the runs leave it unspent, and can be withdrawn
 * then.
 */
export async function withdrawFromNodeFund(input: {
  nodeId: string;
  funder: { userId: string } | { grantId: string };
  reason?: string;
}): Promise<{ ok: true; returnedMicroUsd: number; leftMicroUsd: number }> {
  const group = NODE_FUND_GROUP(input.nodeId);
  const returned = await withTransaction(async (tx) => {
    const rows = await lockedFundRows(tx, group, input.funder);
    return returnFromRows(tx, rows, null, input.reason?.trim() || "Taken back by the funder.");
  });
  if (returned > 0) {
    const { postMessage } = await import("./inbox-service.js");
    await postMessage({
      nodeId: input.nodeId,
      trigger: "node_funded",
      sender: { kind: "system" },
      body: `A funder took back ${owls(returned)} owls of this node's fund, which now holds ${owls(await nodeFundLeftMicroUsd(input.nodeId))} owls.`,
    }).catch(() => undefined);
  }
  return { ok: true, returnedMicroUsd: returned, leftMicroUsd: await nodeFundLeftMicroUsd(input.nodeId) };
}

/**
 * What one funder has in a node's fund now, for the funder's own view and
 * withdraw button.
 */
export async function funderShareMicroUsd(nodeId: string, funder: { userId: string } | { grantId: string }): Promise<number> {
  const [row] = await rawQuery<{ left: number }>(
    `SELECT COALESCE(SUM(al.amount_micro_usd - al.spent_micro_usd), 0)::bigint AS left
       ${LIVE_ROWS_SQL} AND ${"userId" in funder ? "al.user_id" : "al.grant_id"} = $2`,
    [NODE_FUND_GROUP(nodeId), "userId" in funder ? funder.userId : funder.grantId]
  );
  return Number(row?.left ?? 0);
}

export interface NodeFundEntry {
  at: string;
  /** added: put in from outside or kept by the Steward; drawn: onto a run; refunded: returned to funders; returned: unspent by a run, back. */
  kind: "added" | "drawn" | "refunded" | "returned";
  owls: number;
  reason: string | null;
}

/**
 * The fund's history, newest first, as the node's page shows it: amounts and
 * reasons, never who. (Mandates' spending is public on their own pages.)
 */
export async function nodeFundHistory(nodeId: string, limit = 50): Promise<NodeFundEntry[]> {
  const group = NODE_FUND_GROUP(nodeId);
  const rows = await rawQuery<{ at: Date; kind: NodeFundEntry["kind"]; amount: number; reason: string | null }>(
    `SELECT created_at AS at,
            CASE WHEN commissioned_by = '${NODE_FUND_REFUND}' THEN 'refunded'
                 WHEN reason LIKE 'Unspent by a run%' THEN 'returned'
                 ELSE 'added' END AS kind,
            amount_micro_usd::bigint AS amount, reason
       FROM action_allocations
      WHERE exclusion_group = $1 AND action_id IS NULL
     UNION ALL
     SELECT created_at, 'drawn', amount_micro_usd::bigint, reason
       FROM action_allocations
      -- Drawn straight from the fund, by its Steward or by one of the node's
      -- lookouts (a run and what it commissions): no paying run between.
      WHERE fund_group = $1 AND parent_action_id IS NULL
      ORDER BY 1 DESC
      LIMIT $2`,
    [group, limit]
  );
  return rows.map((r) => ({ at: new Date(r.at).toISOString(), kind: r.kind, owls: owls(Number(r.amount)), reason: r.reason }));
}

/**
 * Inside the settlement of a run (settleGroupMoney): money drawn from a
 * node's fund that the run did not spend goes back to the fund, keeping its
 * payer and the time it was first placed, unless the node is no longer
 * active or the mandate behind it has closed. True when it went back, so the
 * caller does not also refund it.
 */
export async function returnUnspentToNodeFund(
  tx: TxQuery,
  r: { fund_group: string | null; grant_id: string | null; user_id: string | null; unspent: number; created_at: Date }
): Promise<boolean> {
  if (!r.fund_group) return false;
  // Drawn from a lookout's budget: back to that budget (lookout-budget-service.ts).
  const lookoutId = lookoutOfBudgetGroup(r.fund_group);
  if (lookoutId) {
    const { returnUnspentToLookoutBudget } = await import("./lookout-budget-service.js");
    return returnUnspentToLookoutBudget(tx, lookoutId, r);
  }
  const nodeId = nodeOfFundGroup(r.fund_group);
  if (!nodeId) return false;
  const [node] = await tx.query(`SELECT 1 FROM claims WHERE id = $1 AND state = 'active'`, [nodeId]);
  if (!node) return false;
  if (r.grant_id) {
    const [active] = await tx.query(`SELECT 1 FROM grants WHERE id = $1 AND status = 'active'`, [r.grant_id]);
    if (!active) return false;
  }
  await insertIntoFund(tx, {
    group: r.fund_group,
    nodeId,
    grantId: r.grant_id,
    userId: r.user_id,
    amount: Number(r.unspent),
    reason: "Unspent by a run it paid for, back in the node's fund.",
    createdAt: r.created_at,
  });
  return true;
}

async function insertIntoFund(
  tx: TxQuery,
  v: { group: string; nodeId: string; grantId: string | null; userId: string | null; amount: number; reason: string; createdAt: Date }
): Promise<void> {
  await tx.query(
    `INSERT INTO action_allocations
       (exclusion_group, action_id, claim_id, grant_id, user_id, amount_micro_usd,
        commissioned_by, reason, sensitivity_label, created_at)
     VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (grant_id, exclusion_group, (COALESCE(action_id::text, '')), (COALESCE(fund_group, '')))
       WHERE released_at IS NULL AND grant_id IS NOT NULL AND spent_micro_usd < amount_micro_usd
     DO UPDATE SET amount_micro_usd = action_allocations.amount_micro_usd + EXCLUDED.amount_micro_usd`,
    [v.group, v.nodeId, v.grantId, v.userId, v.amount, NODE_FUND_COMMISSIONER, v.reason, labelOfGroup(v.group), v.createdAt]
  );
}

/**
 * Funds whose node left the graph, on the executor's tick: a merged node's
 * fund moves to the node it was merged into (at the same label), which is
 * the same claim (§II.9); any other goes back to its funders.
 */
export async function settleOrphanNodeFunds(): Promise<number> {
  const groups = await rawQuery<{ group: string; state: string; merged_into: string | null }>(
    `SELECT DISTINCT al.exclusion_group AS group, c.state, c.merged_into
       FROM minerval_whole.allocation_money al
       JOIN claims c ON al.exclusion_group LIKE '${NODE_FUND_PREFIX}%'
                    AND c.id::text = split_part(substr(al.exclusion_group, ${NODE_FUND_PREFIX.length + 1}), ' @', 1)
      WHERE al.action_id IS NULL AND al.released_at IS NULL AND c.state <> 'active'
      LIMIT 100`
  );
  let settled = 0;
  for (const g of groups) {
    const survivor = g.merged_into ? await activeSurvivor(g.merged_into) : null;
    await withTransaction(async (tx) => {
      const rows = await lockedFundRows(tx, g.group);
      if (!survivor) {
        await returnFromRows(tx, rows, null, "The node left the graph.");
        return;
      }
      const label = labelOfGroup(g.group);
      const to = NODE_FUND_GROUP(survivor, label);
      for (const r of rows) {
        await tx.query(`UPDATE minerval_whole.allocation_money SET released_at = now() WHERE id = $1`, [r.id]);
        await insertIntoFund(tx, {
          group: to,
          nodeId: survivor,
          grantId: r.grant_id,
          userId: r.user_id,
          amount: Number(r.unspent),
          reason: "From the fund of a node merged into this one.",
          createdAt: r.created_at,
        });
      }
    });
    settled++;
  }
  return settled;
}

async function activeSurvivor(id: string): Promise<string | null> {
  const { resolveClaimId } = await import("./claim-alias-service.js");
  const res = await resolveClaimId(id);
  if (!res) return null;
  const [n] = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = $1 AND state = 'active'`, [res.id]);
  return n?.id ?? null;
}

/** The current label's fund group for a node: re-exported for callers that name it in SQL. */
export function currentNodeFundGroup(nodeId: string): string {
  return NODE_FUND_GROUP(nodeId, currentLabel());
}

/** The Grantmaker's fund_node tool (mandate-review.ts, grantmaker.ts): its definition. */
export const FUND_NODE_TOOL = {
  name: "fund_node",
  description:
    "Give part of this mandate's uncommitted budget to a node's own fund, or take back what the fund still holds " +
    "of this mandate's (take_back). The node's Steward spends the fund on whatever would best improve what the " +
    "graph knows about the node: passes on it and on what bears on it, research, ingests, the work on requests, " +
    "formal statements and proof attempts, lookouts. It keeps what later passes need and refunds what the node " +
    "does not. The money counts against this mandate's escrow while it is in the fund, and what the Steward " +
    "refunds comes back. A pass from the fund starts when the node has none underway. The Steward is not told who " +
    "funded it, and decides what the money buys: like any commission, this buys attention, never a conclusion.",
  input_schema: {
    type: "object" as const,
    properties: {
      node_id: { type: "string" },
      owls: { type: "number", description: "How much to give. Not used with take_back." },
      take_back: { type: "boolean", description: "Take back what the fund still holds of this mandate's, in place of giving." },
      note: { type: "string", description: "Why, for the mandate's public record." },
    },
    required: ["node_id", "note"],
  },
};

/** Execute fund_node for a mandate. The caller applies a review pass's move cap to a give. */
export async function executeFundNode(grantId: string, input: Record<string, unknown>): Promise<string> {
  const nodeId = String(input.node_id ?? "").trim();
  const note = String(input.note ?? "").trim();
  if (!note) return JSON.stringify({ ok: false, problem: "note is required: it is the public record of the move." });
  if (input.take_back === true) {
    const res = await withdrawFromNodeFund({ nodeId, funder: { grantId }, reason: note });
    return JSON.stringify({ ok: true, returned_owls: owls(res.returnedMicroUsd), fund_owls: owls(res.leftMicroUsd) });
  }
  const amount = Math.round(Number(input.owls ?? 0) * 1_000_000);
  const res = await fundNode({ nodeId, payer: { kind: "grant", grantId }, amountMicroUsd: amount, reason: note });
  if (!res.ok) return JSON.stringify({ ok: false, code: res.code, problem: res.message });
  return JSON.stringify({
    ok: true,
    fund_owls: owls(res.leftMicroUsd),
    pass: res.pass === "commissioned" ? `a pass from the fund started, at ${owls(res.passBudgetMicroUsd)} owls` : "a pass on the node is already underway; its inbox was told",
  });
}
