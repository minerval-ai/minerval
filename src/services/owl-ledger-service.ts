/**
 * Owl ledger service — the accounting core of the owl economy.
 *
 * Every earn and spend is an explicit signed row in owl_ledger (face-value
 * micro-USD); balance = SUM(amount_micro_usd). This replaced the derived
 * "usage beyond the monthly grant" model: llm_usage remains internal cost
 * observability, but the bill is the ledger. See src/services/owl.ts for the
 * unit itself and docs/accounts.md for the product shape.
 *
 * Charges are conditional inserts guarded by a balance subquery, run under
 * the user's owl-balance lock (withOwlBalanceLock) so racing debits queue
 * and each guard sees every earlier one — parallel requests cannot overdraw
 * a balance — and every path that fails after charging refunds explicitly.
 */
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { getDb, rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { owlLedger } from "../db/schema.js";
import { loadConfig } from "../config.js";
import { owlsToMicroUsd, type PricedOp } from "./owl.js";
import { GUEST_EXTERNAL_ID_PREFIX } from "./guest-account.js";
import { allowanceLeft, countAgainstAllowance } from "./organization-spending.js";

export const OWL_REASONS = {
  purchase: "purchase",
  signupGrant: "signup_grant",
  monthlyGrant: "monthly_grant",
  /** The owls a guest on /ask is given (guest-service.ts). */
  guestGrant: "guest_grant",
  contributionAward: "contribution_award",
  charge: "charge",
  refund: "refund",
  /** The unused fraction of a charged cap, returned after the meter ran. */
  meterSettlement: "meter_settlement",
  /** Owls put toward one claim's assessment (claim_contributions). */
  claimContribution: "claim_contribution",
  /** Owls put toward the work on one request (its ledger row). */
  requestContribution: "request_contribution",
  escrowHold: "escrow_hold",
  escrowRefund: "escrow_refund",
  adminAdjust: "admin_adjust",
  /**
   * Owls an administrator created, in a deployment that creates its own
   * (owl-creation-service.ts): into an account's balance, or into the
   * deployment's own account on their way into a mandate's budget.
   */
  owlCreated: "owl_created",
  /**
   * A prize paid in owls (docs/mathematics.md §8.7): promotional credit
   * granted at one owl per dollar, net of withholding, never expiring and
   * never convertible to cash. Kept apart from contribution_award so the
   * leaderboard's lifetime-earned sum never counts it.
   */
  prizeAward: "prize_award",
} as const;

/**
 * Refused because a supporter put the account's spending on hold. The error
 * handler answers it as 403 SPENDING_HELD with the reason the supporter gave.
 */
export class SpendingHeldError extends Error {
  readonly code = "SPENDING_HELD";
  constructor(readonly holdReason: string | null) {
    super(
      "This account's spending is on hold" +
        (holdReason ? `: ${holdReason.replace(/[.\s]+$/, "")}.` : ".") +
        " It can still read its account and ask for help from /account."
    );
    this.name = "SpendingHeldError";
  }
}

/** Spendable balance in face-value micro-USD. Can be 0, never negative in
 * normal operation (charges are balance-guarded). */
export async function getOwlBalanceMicroUsd(userId: string): Promise<number> {
  const db = getDb();
  const [row] = await db
    .select({
      total: sql<number>`coalesce(sum(${owlLedger.amountMicroUsd}), 0)::bigint`,
    })
    .from(owlLedger)
    .where(eq(owlLedger.userId, userId));
  return Number(row?.total ?? 0);
}

/**
 * Run a balance-guarded debit under the user's owl-balance lock. Every
 * debit written behind `SUM(amount_micro_usd) >= amount` goes through
 * here: the guard alone is not enough, because under READ COMMITTED each
 * racing INSERT evaluates it against its own statement snapshot, so N
 * parallel debits all read the same pre-debit balance and all land. The
 * per-user transaction-scoped advisory lock is the transaction's FIRST
 * statement and the guarded INSERT a later one, so the guard's snapshot
 * includes every debit committed by an earlier holder. One key for every
 * debit path: a contribution, an escrow, an allocation and a charge all
 * queue on the same lock.
 *
 * Deadlock-free by construction: a waiter has taken nothing else in its
 * transaction yet, and `fn` must stay on `tx` (no second connection,
 * nothing else that takes this lock) and callers must not hold another
 * open transaction around it, so the holder never waits on a waiter. The
 * lock releases at COMMIT/ROLLBACK.
 */
export async function withOwlBalanceLock<T>(
  userId: string,
  fn: (tx: TxQuery) => Promise<T>
): Promise<T> {
  return withTransaction(async (tx) => {
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('owl-balance:' || $1, 0))`,
      [userId]
    );
    // A supporter's hold on the account's spending (docs/support.md,
    // "Suspending an account"). Every debit passes through here, so this is
    // the one place it is checked.
    const [held] = await tx.query<{ spending_hold_reason: string | null }>(
      `SELECT spending_hold_reason FROM contributors WHERE id = $1 AND spending_held_at IS NOT NULL`,
      [userId]
    );
    if (held) throw new SpendingHeldError(held.spending_hold_reason);
    const result = await fn(tx);
    // A debit made as an organization by a member or deployment with an
    // allowance counts against it, or is rolled back (organization-spending.ts).
    await countAgainstAllowance(tx, userId);
    return result;
  });
}

export interface OwlEntryInput {
  userId: string;
  /** Signed face-value micro-USD: positive credits, negative debits. */
  amountMicroUsd: number;
  reason: string;
  op?: PricedOp | null;
  claimId?: string | null;
  contributionId?: string | null;
  jobId?: string | null;
  /** Unique key making the write idempotent (grants, webhook retries). */
  idempotencyKey?: string | null;
  stripeEventId?: string | null;
}

/**
 * Append a ledger row. With an idempotencyKey, re-delivery is a no-op.
 * Returns true when a row was inserted, false on a duplicate key.
 */
export async function recordOwlEntry(input: OwlEntryInput): Promise<boolean> {
  const db = getDb();
  const inserted = await db
    .insert(owlLedger)
    .values({
      userId: input.userId,
      amountMicroUsd: input.amountMicroUsd,
      reason: input.reason,
      op: input.op ?? null,
      claimId: input.claimId ?? null,
      contributionId: input.contributionId ?? null,
      jobId: input.jobId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      stripeEventId: input.stripeEventId ?? null,
    })
    .onConflictDoNothing({ target: owlLedger.idempotencyKey })
    .returning({ id: owlLedger.id });
  return inserted.length > 0;
}

/**
 * Charge an operation's cap: insert the debit only if the balance covers it.
 * Returns the ledger entry id when charged, null when the balance was
 * insufficient. The insert runs under the user's owl-balance lock, so
 * concurrent debits serialize and can never overdraw the balance. A zero
 * cap returns "free" (no row).
 *
 * With an idempotencyKey, a retried charge (a requeued order whose first
 * attempt crashed after debiting) returns the EXISTING entry instead of
 * debiting again.
 *
 * The cap is not the price: after the run, settleMeteredCharge returns
 * whatever the meter didn't use. Charging the full cap up front is what
 * makes the ceiling trustworthy — the balance can never go negative
 * mid-run, and the figure on the button is the worst case.
 */
export async function chargeOwls(input: {
  userId: string;
  priceOwls: number;
  op: PricedOp;
  claimId?: string | null;
  contributionId?: string | null;
  idempotencyKey?: string | null;
}): Promise<{ charged: boolean; entryId: string | null }> {
  const priceMicro = owlsToMicroUsd(input.priceOwls);
  if (priceMicro <= 0) return { charged: true, entryId: null };
  const rows = await withOwlBalanceLock(input.userId, (tx) =>
    tx.query<{ id: string }>(
      `INSERT INTO owl_ledger
         (user_id, amount_micro_usd, reason, op, claim_id, contribution_id,
          idempotency_key)
       SELECT $1, $2, 'charge', $3, $4, $5, $7
        WHERE (SELECT COALESCE(SUM(amount_micro_usd), 0)
                 FROM owl_ledger WHERE user_id = $1) >= $6
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        input.userId,
        -priceMicro,
        input.op,
        input.claimId ?? null,
        input.contributionId ?? null,
        priceMicro,
        input.idempotencyKey ?? null,
      ]
    )
  );
  if (rows.length > 0) return { charged: true, entryId: rows[0]!.id };
  if (input.idempotencyKey) {
    const [existing] = await rawQuery<{ id: string }>(
      `SELECT id FROM owl_ledger WHERE idempotency_key = $1`,
      [input.idempotencyKey]
    );
    if (existing) return { charged: true, entryId: existing.id };
  }
  return { charged: false, entryId: null };
}

/**
 * Debit metered cost as it is incurred, for work that has no cap (the
 * Assistant, which is bounded by its user's balance alone). The debit is
 * what the balance holds, at most `microUsd`: a run's last model call can
 * finish past a balance that reached zero while it ran, and the platform
 * absorbs that fraction, as it absorbs cost past a cap. Returns what was
 * debited and the balance left, both read under the user's balance lock.
 */
export async function chargeMetered(input: {
  userId: string;
  microUsd: number;
  /** What the money paid for, shown in the owl history. */
  op: string;
}): Promise<{ chargedMicroUsd: number; balanceMicroUsd: number }> {
  const want = Math.max(0, Math.round(input.microUsd));
  return withOwlBalanceLock(input.userId, async (tx) => {
    const [row] = await tx.query<{ balance: string }>(
      `SELECT COALESCE(SUM(amount_micro_usd), 0)::bigint AS balance
         FROM owl_ledger WHERE user_id = $1`,
      [input.userId]
    );
    const balance = Math.max(0, Number(row?.balance ?? 0));
    // Spent as an organization, the allowance bounds it as the balance does.
    const left = await allowanceLeft(tx, input.userId);
    const charged = Math.min(want, balance, left ?? Number.POSITIVE_INFINITY);
    if (charged > 0) {
      await tx.query(
        `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, op)
         VALUES ($1, $2, 'charge', $3)`,
        [input.userId, -charged, input.op]
      );
    }
    return { chargedMicroUsd: charged, balanceMicroUsd: balance - charged };
  });
}

/**
 * Attach a contribution to an already-written charge row. Used by proposal
 * flows where the charge is taken first (charge-at-start) and the
 * contribution row is minted right after — the link is what lets a later
 * intake rejection refund the exact charge.
 */
export async function attachChargeContribution(
  entryId: string,
  contributionId: string
): Promise<void> {
  await rawQuery(`UPDATE owl_ledger SET contribution_id = $1 WHERE id = $2`, [
    contributionId,
    entryId,
  ]);
}

/**
 * Refund the charge behind a rejected proposal, exactly once. Good-faith
 * contribution is free (#71): a claim/source proposal charge buys the
 * assessment work that follows acceptance, so a rejection returns it. The
 * idempotency key makes review + arbitration paths safely re-entrant.
 */
export async function refundChargeForContribution(
  contributionId: string
): Promise<boolean> {
  const rows = await rawQuery<{
    user_id: string;
    amount_micro_usd: number;
    op: string | null;
    claim_id: string | null;
  }>(
    `SELECT user_id, amount_micro_usd, op, claim_id
       FROM owl_ledger
      WHERE contribution_id = $1 AND reason = 'charge'
      ORDER BY created_at ASC`,
    [contributionId]
  );
  if (rows.length === 0) return false;
  // Never refund past what each user is still out on this contribution:
  // credits already issued against it (meter settlements, refunds from
  // other paths like a cancelled pre-paid order) reduce the refund, so the
  // round trip can't net positive.
  const credits = await rawQuery<{ user_id: string; total: number }>(
    `SELECT user_id, COALESCE(SUM(amount_micro_usd), 0)::bigint AS total
       FROM owl_ledger
      WHERE contribution_id = $1
        AND reason IN ('meter_settlement', 'refund')
      GROUP BY user_id`,
    [contributionId]
  );
  const creditLeft = new Map(
    credits.map((c) => [c.user_id, Number(c.total)])
  );
  let refunded = false;
  for (const [i, row] of rows.entries()) {
    const charge = -Number(row.amount_micro_usd);
    const credit = creditLeft.get(row.user_id) ?? 0;
    const owed = Math.max(0, charge - credit);
    creditLeft.set(row.user_id, Math.max(0, credit - charge));
    if (owed <= 0) continue;
    const inserted = await recordOwlEntry({
      userId: row.user_id,
      amountMicroUsd: owed,
      reason: OWL_REASONS.refund,
      op: (row.op as PricedOp | null) ?? null,
      claimId: row.claim_id,
      contributionId,
      idempotencyKey: `refund:contribution:${contributionId}:${i}`,
    });
    refunded = refunded || inserted;
  }
  return refunded;
}

/**
 * Settle a cap charge against what the meter says the run really cost.
 * Credits back max(0, cap − metered): the user pays metered cost-plus, up
 * to the cap; overage past the cap is absorbed by the platform, never
 * charged. Idempotent per settleKey, so retried completion paths cannot
 * double-credit. A no-op when nothing is owed back (metered ≥ cap). A
 * successful run the meter saw as free settles the WHOLE cap back — the
 * user pays the meter, and the meter said zero.
 */
export async function settleMeteredCharge(input: {
  userId: string;
  capMicroUsd: number;
  meteredMicroUsd: number;
  /** Unique key for this settlement, e.g. `settle:order:<id>` or the charge entry id. */
  settleKey: string;
  op: PricedOp;
  claimId?: string | null;
  contributionId?: string | null;
  jobId?: string | null;
}): Promise<{ settledMicroUsd: number }> {
  const unused = Math.max(
    0,
    Math.round(input.capMicroUsd) - Math.max(0, Math.round(input.meteredMicroUsd))
  );
  if (unused <= 0 || input.meteredMicroUsd < 0) {
    return { settledMicroUsd: 0 };
  }
  const inserted = await recordOwlEntry({
    userId: input.userId,
    amountMicroUsd: unused,
    reason: OWL_REASONS.meterSettlement,
    op: input.op,
    claimId: input.claimId ?? null,
    contributionId: input.contributionId ?? null,
    jobId: input.jobId ?? null,
    idempotencyKey: `settle:${input.settleKey}`,
  });
  return { settledMicroUsd: inserted ? unused : 0 };
}

/** Compensate a charge whose operation failed after the debit was taken. */
export async function refundOwls(input: {
  userId: string;
  priceOwls: number;
  op: PricedOp;
  claimId?: string | null;
  contributionId?: string | null;
}): Promise<void> {
  await recordOwlEntry({
    userId: input.userId,
    amountMicroUsd: owlsToMicroUsd(input.priceOwls),
    reason: OWL_REASONS.refund,
    op: input.op,
    claimId: input.claimId ?? null,
    contributionId: input.contributionId ?? null,
  });
}

/**
 * Ensure the free-tier grants are on a person's ledger: the one-time signup
 * grant and this month's trickle. An organization or the platform gets none. Idempotent via unique keys, so it's safe (and
 * cheap) to call from every entitlement read — which is what makes the
 * monthly grant "lazy": it lands the first time the user shows up in a month.
 */
export async function ensureFreeGrants(userId: string): Promise<void> {
  const config = loadConfig();
  if (config.signupGrantOwls <= 0 && config.monthlyGrantOwls <= 0) return;
  // The free tier is a person's. An organization is made for nothing and
  // given nothing (docs/organizations.md, "Making one"): granting it owls
  // would let anyone mint them by making organizations, which its members
  // can then spend as it. The platform account is funded by the operator.
  const [account] = await rawQuery<{ kind: string; external_id: string | null }>(
    `SELECT kind, external_id FROM contributors WHERE id = $1`,
    [userId]
  );
  if (account && account.kind !== "person") return;
  // A guest is given its guest allowance and nothing else: the signup grant
  // is for an account, which is what a guest is asked to make.
  if (account?.external_id?.startsWith(GUEST_EXTERNAL_ID_PREFIX)) return;
  if (config.signupGrantOwls > 0) {
    await recordOwlEntry({
      userId,
      amountMicroUsd: owlsToMicroUsd(config.signupGrantOwls),
      reason: OWL_REASONS.signupGrant,
      idempotencyKey: `signup:${userId}`,
    });
  }
  if (config.monthlyGrantOwls > 0) {
    const month = new Date().toISOString().slice(0, 7); // YYYY-MM (UTC)
    await recordOwlEntry({
      userId,
      amountMicroUsd: owlsToMicroUsd(config.monthlyGrantOwls),
      reason: OWL_REASONS.monthlyGrant,
      idempotencyKey: `monthly:${userId}:${month}`,
    });
  }
}

export interface OwlLedgerEntryView {
  id: string;
  amountMicroUsd: number;
  reason: string;
  op: string | null;
  claimId: string | null;
  contributionId: string | null;
  jobId: string | null;
  /**
   * For a meter settlement, the charge it returns part of: the hold and its
   * return are one piece of work, and the owl history shows them as one line.
   * Null for every other entry, and where the charge is not known.
   */
  settlesEntryId: string | null;
  createdAt: Date;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SETTLES_ENTRY = new RegExp(`^settle:(${UUID})$`, "i");
const SETTLES_ORDER = new RegExp(`^settle:order:(${UUID})$`, "i");

/**
 * What a settlement's idempotency key says it settled. settleMeteredCharge
 * is called with the charge's own entry id (quota, URL extraction) or with
 * `order:<id>` (the order pipeline), so the key already names the charge;
 * nothing new is stored to pair the two.
 */
export function settledChargeRef(
  idempotencyKey: string | null
): { entryId: string } | { orderId: string } | null {
  if (!idempotencyKey) return null;
  const entry = SETTLES_ENTRY.exec(idempotencyKey);
  if (entry) return { entryId: entry[1]!.toLowerCase() };
  const order = SETTLES_ORDER.exec(idempotencyKey);
  if (order) return { orderId: order[1]!.toLowerCase() };
  return null;
}

/** The user's owl history, newest first — powers the account-page table. */
export async function listOwlLedger(
  userId: string,
  limit = 50,
  opts: { offset?: number; jobId?: string; since?: Date; until?: Date } = {}
): Promise<OwlLedgerEntryView[]> {
  const conditions = [eq(owlLedger.userId, userId)];
  if (opts.jobId) conditions.push(eq(owlLedger.jobId, opts.jobId));
  if (opts.since) conditions.push(gte(owlLedger.createdAt, opts.since));
  if (opts.until) conditions.push(lte(owlLedger.createdAt, opts.until));
  const db = getDb();
  const rows = await db
    .select({
      id: owlLedger.id,
      amountMicroUsd: owlLedger.amountMicroUsd,
      reason: owlLedger.reason,
      op: owlLedger.op,
      claimId: owlLedger.claimId,
      contributionId: owlLedger.contributionId,
      jobId: owlLedger.jobId,
      idempotencyKey: owlLedger.idempotencyKey,
      createdAt: owlLedger.createdAt,
    })
    .from(owlLedger)
    .where(and(...conditions))
    .orderBy(sql`${owlLedger.createdAt} desc`)
    .limit(limit)
    .offset(Math.max(0, opts.offset ?? 0));

  const refs = rows.map((r) =>
    r.reason === OWL_REASONS.meterSettlement ? settledChargeRef(r.idempotencyKey) : null
  );
  // An order's charge: the entry the dispatcher wrote when the run began,
  // or, for an order a proposal paid for, that proposal's charge.
  const orderIds = [...new Set(refs.flatMap((r) => (r && "orderId" in r ? [r.orderId] : [])))];
  const orderCharge = new Map<string, string>();
  if (orderIds.length > 0) {
    const found = await rawQuery<{ id: string; entry_id: string | null }>(
      `SELECT o.id,
              COALESCE(o.charge_entry_id,
                       (SELECT l.id FROM owl_ledger l
                         WHERE l.contribution_id = o.contribution_id
                           AND l.user_id = o.user_id
                           AND l.reason = 'charge'
                         ORDER BY l.created_at ASC
                         LIMIT 1)) AS entry_id
         FROM assessment_orders o
        WHERE o.user_id = $1 AND o.id = ANY($2::uuid[])`,
      [userId, orderIds]
    );
    for (const o of found) if (o.entry_id) orderCharge.set(o.id, o.entry_id);
  }

  return rows.map(({ idempotencyKey: _key, ...r }, i) => {
    const ref = refs[i];
    return {
      ...r,
      amountMicroUsd: Number(r.amountMicroUsd),
      settlesEntryId: !ref
        ? null
        : "entryId" in ref
          ? ref.entryId
          : (orderCharge.get(ref.orderId) ?? null),
    };
  });
}
