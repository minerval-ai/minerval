/**
 * Which closed mandates still owe their funders a refund, and how much
 * (#1811). Reads only: the whole audit runs in one read-only transaction,
 * and there is no option that writes.
 *
 * For each completed or cancelled mandate it works out what closing it
 * should have returned (its escrow, less what was spent and committed when
 * it closed, divided by settlementShares as the refund divides it) and
 * compares that with what each funder was paid.
 *
 *   - Spend is counted as at the close. A run still going when its mandate
 *     closed was paid for by no one after that, so what it metered later is
 *     not taken from the refund; it is shown as `metered after close`.
 *   - An `escrow_refund` on the mandate's job counts as paid whatever its
 *     key, so a correction written with that reason and job clears the row.
 *   - Money a mandate regranted that came back after it had closed went
 *     straight to its funder, and is not owed again.
 *   - Prize money is read as it stands now. A row with prizes is marked, to
 *     be checked by hand.
 *
 *   npx tsx scripts/refund-audit.ts          # what is owed, in owls
 *   npx tsx scripts/refund-audit.ts --json   # the same, in micro-USD
 */
import "../src/load-env.js";
import { pathToFileURL } from "node:url";
import { closeDb, withTransaction, type TxQuery } from "../src/db/client.js";
import { withSystemClearance } from "../src/db/clearance.js";
import { settlementShares } from "../src/services/budget-job-service.js";
import { grantEscrowBreakdown } from "../src/services/regrant-service.js";
import { microUsdToOwls } from "../src/services/owl.js";

const REASON = "The operator audits what closed mandates refunded, at every label: money only.";

export interface Shortfall {
  /** A person, or a regrant and the mandate it came from. */
  to: { userId: string } | { regrantId: string; fromGrantId: string };
  owedMicroUsd: number;
  paidMicroUsd: number;
  shortMicroUsd: number;
}

export interface AuditRow {
  grantId: string;
  jobId: string;
  status: string;
  closedAt: string | null;
  escrowMicroUsd: number;
  /** Spent, regranted and held for prizes, as at the close. */
  committedMicroUsd: number;
  prizesMicroUsd: number;
  meteredAfterCloseMicroUsd: number;
  shortfalls: Shortfall[];
  shortMicroUsd: number;
}

export interface Audit {
  closed: number;
  owed: AuditRow[];
  totalShortMicroUsd: number;
}

async function auditOne(
  tx: TxQuery,
  g: { id: string; status: string; job_id: string; user_id: string; budget: string; completed_at: string | null }
): Promise<AuditRow> {
  const money = await grantEscrowBreakdown({ id: g.id, budgetJobId: g.job_id }, tx);
  const [usage] = await tx.query<{ at_close: string; after_close: string }>(
    `SELECT COALESCE(SUM(cost_micro_usd) FILTER (WHERE $2::timestamptz IS NULL OR created_at <= $2), 0)::bigint AS at_close,
            COALESCE(SUM(cost_micro_usd) FILTER (WHERE created_at > $2::timestamptz), 0)::bigint AS after_close
       FROM llm_usage WHERE job_id = $1`,
    [g.job_id, g.completed_at]
  );
  const [returned] = await tx.query<{ total: string }>(
    `SELECT COALESCE(SUM(l.amount_micro_usd), 0)::bigint AS total
       FROM minerval_whole.regrant_money r
       JOIN grants t ON t.id = r.to_grant_id
       JOIN owl_ledger l ON l.idempotency_key = 'escrow_refund:' || t.budget_job_id || ':regrant:' || r.id
      WHERE r.from_grant_id = $1`,
    [g.id]
  );
  // The breakdown's own terms, with the metered part cut off at the close.
  const shares = money.spent - money.outsideLedger;
  const spent = shares + Math.max(0, Number(usage!.at_close) - shares);
  const committed = spent + money.regrants + money.prizes + Number(returned!.total);
  const unspent = Math.max(0, Number(g.budget) - committed);

  const due = await settlementShares({ id: g.job_id, userId: g.user_id }, unspent, tx);
  const paid = await tx.query<{ user_id: string; total: string }>(
    `SELECT user_id, SUM(amount_micro_usd)::bigint AS total FROM owl_ledger
      WHERE job_id = $1 AND reason = 'escrow_refund'
        AND COALESCE(idempotency_key, '') NOT LIKE '%:regrant:%'
      GROUP BY user_id`,
    [g.job_id]
  );
  const stamped = await tx.query<{ id: string; refunded: string }>(
    `SELECT id, refunded_micro_usd::bigint AS refunded FROM minerval_whole.regrant_money WHERE to_grant_id = $1`,
    [g.id]
  );
  const paidTo = new Map(paid.map((p) => [p.user_id, Number(p.total)]));
  const stampOf = new Map(stamped.map((r) => [r.id, Number(r.refunded)]));
  const shortfalls = [
    ...due.shares.map((s) => ({ to: { userId: s.userId }, owed: s.amount, paid: paidTo.get(s.userId) ?? 0 })),
    ...due.grantShares.map((s) => ({
      to: { regrantId: s.regrantId, fromGrantId: s.fromGrantId },
      owed: s.amount,
      paid: stampOf.get(s.regrantId) ?? 0,
    })),
  ]
    .map((s) => ({ to: s.to, owedMicroUsd: s.owed, paidMicroUsd: s.paid, shortMicroUsd: s.owed - s.paid }))
    .filter((s) => s.shortMicroUsd > 0);
  return {
    grantId: g.id,
    jobId: g.job_id,
    status: g.status,
    closedAt: g.completed_at ? new Date(g.completed_at).toISOString() : null,
    escrowMicroUsd: Number(g.budget),
    committedMicroUsd: committed,
    prizesMicroUsd: money.prizes,
    meteredAfterCloseMicroUsd: Number(usage!.after_close),
    shortfalls,
    shortMicroUsd: shortfalls.reduce((n, s) => n + s.shortMicroUsd, 0),
  };
}

export async function auditRefunds(): Promise<Audit> {
  return withSystemClearance(REASON, () =>
    withTransaction(async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      const closed = await tx.query<{
        id: string;
        status: string;
        job_id: string;
        user_id: string;
        budget: string;
        /** As Postgres writes it: a Date drops the microseconds, and spend in the close's own millisecond would read as after it. */
        completed_at: string | null;
      }>(
        `SELECT g.id, g.status, j.id AS job_id, j.user_id, j.budget_micro_usd::bigint AS budget, j.completed_at::text AS completed_at
           FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
          WHERE g.status IN ('completed', 'cancelled')
          ORDER BY j.completed_at NULLS FIRST, g.id`
      );
      const rows: AuditRow[] = [];
      for (const g of closed) rows.push(await auditOne(tx, g));
      const owed = rows.filter((r) => r.shortMicroUsd > 0);
      return { closed: rows.length, owed, totalShortMicroUsd: owed.reduce((n, r) => n + r.shortMicroUsd, 0) };
    })
  );
}

const owls = (micro: number) => microUsdToOwls(micro).toFixed(2);

async function main(): Promise<void> {
  const audit = await auditRefunds();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(audit, null, 2));
    return;
  }
  for (const r of audit.owed) {
    console.log(
      `${r.grantId} (${r.status} ${r.closedAt ?? "at an unknown time"}): escrow ${owls(r.escrowMicroUsd)}, ` +
        `committed ${owls(r.committedMicroUsd)}, metered after close ${owls(r.meteredAfterCloseMicroUsd)}` +
        (r.prizesMicroUsd > 0 ? `, prizes ${owls(r.prizesMicroUsd)}: CHECK BY HAND` : "")
    );
    for (const s of r.shortfalls) {
      const to = "userId" in s.to ? `account ${s.to.userId}` : `regrant ${s.to.regrantId} from mandate ${s.to.fromGrantId}`;
      console.log(`  ${to}: owed ${owls(s.owedMicroUsd)}, paid ${owls(s.paidMicroUsd)}, short ${owls(s.shortMicroUsd)}`);
    }
  }
  console.log(`${audit.owed.length} of ${audit.closed} closed mandates owe a refund: ${owls(audit.totalShortMicroUsd)} owls in all. Nothing was changed.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}
