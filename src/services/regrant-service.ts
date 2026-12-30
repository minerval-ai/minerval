/**
 * Regrants — grants funding grants, as peers.
 *
 * All grants live on the same level: any mandate can be funded separately
 * (user contributions) AND put its own budget behind other mandates. That
 * is how a mandate carves ingestion out to another Grantmaker, or splits
 * basic research from applications — not by nesting sub-grants, but by
 * funding a sibling it doesn't control.
 *
 * The mechanics are escrow-to-escrow: a regrant increases the target's
 * budget job and counts against the source's committed money (the same
 * headroom that bounds its allocations), and when the target settles with
 * unspent budget the source's share returns to its escrow, pro rata with
 * the target's user contributors (budget-job-service.refundUnspentBudget).
 * A regrant is money, not command: it buys the target mandate more reach
 * and gives the source no say over the target's judgment.
 */
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { microUsdToOwls, owlsToMicroUsd } from "./owl.js";
import { prizeCommitmentSql } from "./prize-commitment.js";
import { currentLabel } from "../llm/usage-context.js";

/** Total this grant has regranted to others (net of returned shares). */
export async function regrantsOutMicroUsd(grantId: string): Promise<number> {
  const [row] = await rawQuery<{ total: number }>(
    `SELECT COALESCE(SUM(amount_micro_usd - refunded_micro_usd), 0)::bigint
       AS total
       FROM minerval_whole.regrant_money WHERE from_grant_id = $1`,
    [grantId]
  );
  return Number(row?.total ?? 0);
}

/**
 * A mandate's escrow, term by term, in micro-USD. These are the figures
 * every report of a mandate's money uses (allocation_report and
 * get_mandate_allocation, grant_overview, the public summary, the review
 * briefing), so they agree with each other and with the headroom check:
 * spent + held + regrants + prizes = committed, and the escrow less
 * committed is what remains (#849).
 */
export interface GrantEscrowBreakdown {
  /** Consumed allocation shares plus metered spend on the job that no
   * share accounts for, what runs still going have spent among it. Ledger
   * runs metered to the job are in both llm_usage and the shares, and
   * count once. */
  spent: number;
  /** The part of `spent` that no allocation share accounts for: metered
   * to the mandate's job outside the ledger (the Grantmaker's chat with
   * the funder, a run's overage on a row no mandate allocation covered),
   * without what runs still going have spent of their holds.
   * It draws on the escrow and is not held to the pace. */
  outsideLedger: number;
  /** Unspent remainders of allocations not yet released: money held by
   * commissioned work that is waiting or running, less what a running one
   * has already spent of it. */
  held: number;
  /** Regranted to other mandates, net of returned shares. */
  regrants: number;
  /** The prize term (prize-commitment.ts): bounties held, prizes paid,
   * and the prize-review reserve. */
  prizes: number;
  /** The sum of the four: what the escrow is already good for. */
  committed: number;
}

/**
 * Everything this grant's escrow is already good for: consumed + outstanding
 * allocation shares, NON-LEDGER metered spend on its job (management
 * conversations etc. — llm_usage minus what ledger runs already consumed as
 * shares, so a self-funded run isn't counted twice), regrants out, and the
 * prize term (prize-commitment.ts: bounties held against this escrow,
 * prizes paid from it, and the prize-review reserve). Headroom for any new
 * commitment is budget minus this. One statement, so the snapshot is
 * consistent.
 */
export async function grantCommittedMicroUsd(
  grant: {
    id: string;
    budgetJobId: string;
  },
  tx?: TxQuery
): Promise<number> {
  return (await grantEscrowBreakdown(grant, tx)).committed;
}

/**
 * What a mandate's runs still going have metered to its job out of the
 * money held for them, as one scalar expression in micro-USD. A call is
 * metered as it is made and an allocation's share is written only when the
 * run settles, so until then the same owls are in the job's metered total
 * and in the hold; committed money takes them off once (#1815). Never more
 * than the row's hold: a run past its hold has spent escrow no hold covers.
 * A run counts from when it claimed the row (actions.run_started_at), so an
 * attempt that died and was tried again is still spend of its own.
 */
export function runningMeteredSql(grantIdExpr: string, jobIdExpr: string): string {
  return `COALESCE((
      SELECT SUM(LEAST(run.hold, run.metered))
        FROM (SELECT SUM(ral.amount_micro_usd - ral.spent_micro_usd) AS hold,
                     COALESCE((SELECT SUM(ru.cost_micro_usd) FROM llm_usage ru
                                WHERE ru.action_id = ra.id AND ru.job_id = ${jobIdExpr}
                                  AND ru.created_at >= ra.run_started_at), 0) AS metered
                FROM minerval_whole.allocation_money ral
                JOIN actions ra ON ra.exclusion_group = ral.exclusion_group AND ra.status = 'running'
                               AND (ral.action_id IS NULL OR ral.action_id = ra.id)
               WHERE ral.grant_id = ${grantIdExpr} AND ral.released_at IS NULL
               GROUP BY ra.id, ra.run_started_at) run), 0)::bigint`;
}

/**
 * The escrow's terms for a list of mandates (`$1` their grant ids, `$2`
 * their budget jobs, in the same order), one row each: one statement for one
 * mandate or for a page of them, so a list of mandates and a mandate's own
 * page cannot count its money differently. Each table is read once for the
 * whole list, grouped, rather than once per mandate and term.
 */
const ESCROW_TERMS_SQL = `
  SELECT ge.grant_id,
         COALESCE(al.shares, 0)::bigint AS shares,
         COALESCE(al.outstanding, 0)::bigint AS outstanding,
         -- Metered spend on this job that NO allocation share accounts for.
         --
         -- This used to subtract actions.metered_cost_micro_usd — the full cost
         -- of every ledger run — when what it means to subtract is what those
         -- runs consumed AS SHARES. The two differ by exactly the overage on
         -- runs that cost more than they were allocated, so the old form
         -- cancelled that overage out and left it in no term at all (23.57 owls
         -- on the General mandate's first epoch, invisible to its own escrow).
         -- Subtracting shares means anything spent and not shared counts here.
         GREATEST(0, COALESCE(u.metered, 0) - COALESCE(al.shares, 0))::bigint AS nonledger,
         -- The part of that total a run still going has spent of its hold.
         ${runningMeteredSql("ge.grant_id", "ge.job_id")} AS running,
         COALESCE(rg.total, 0)::bigint AS regrants,
         -- Bounties held against this escrow, prizes paid from it, and the
         -- prize-review reserve: one fragment, shared with the settlement
         -- statement so the two readings cannot drift.
         ${prizeCommitmentSql("ge.grant_id")} AS prizes
    FROM unnest($1::uuid[], $2::uuid[]) AS ge(grant_id, job_id)
    LEFT JOIN (
      SELECT grant_id,
             SUM(spent_micro_usd) AS shares,
             SUM(amount_micro_usd - spent_micro_usd) FILTER (WHERE released_at IS NULL) AS outstanding
        FROM minerval_whole.allocation_money
       WHERE grant_id = ANY($1::uuid[])
       GROUP BY grant_id
    ) al ON al.grant_id = ge.grant_id
    LEFT JOIN (
      SELECT job_id, SUM(cost_micro_usd) AS metered
        FROM llm_usage
       WHERE job_id = ANY($2::uuid[])
       GROUP BY job_id
    ) u ON u.job_id = ge.job_id
    LEFT JOIN (
      SELECT from_grant_id, SUM(amount_micro_usd - refunded_micro_usd) AS total
        FROM minerval_whole.regrant_money
       WHERE from_grant_id = ANY($1::uuid[])
       GROUP BY from_grant_id
    ) rg ON rg.from_grant_id = ge.grant_id`;

interface EscrowTermsRow {
  shares: number | string;
  outstanding: number | string;
  nonledger: number | string;
  running: number | string;
  regrants: number | string;
  prizes: number | string;
}

function breakdownOf(row: EscrowTermsRow | undefined): GrantEscrowBreakdown {
  const nonledger = Number(row?.nonledger ?? 0);
  const spent = Number(row?.shares ?? 0) + nonledger;
  // Spent as it is metered, so it leaves the hold as it does: the two terms
  // never hold the same owls. No more than the metered part of `spent`, so
  // what comes off the hold is always counted there.
  const running = Math.min(Number(row?.running ?? 0), nonledger);
  const held = Number(row?.outstanding ?? 0) - running;
  const regrants = Number(row?.regrants ?? 0);
  const prizes = Number(row?.prizes ?? 0);
  const outsideLedger = nonledger - running;
  return { spent, outsideLedger, held, regrants, prizes, committed: spent + held + regrants + prizes };
}

/** grantCommittedMicroUsd's terms, for the reports that show them. */
export async function grantEscrowBreakdown(
  grant: {
    id: string;
    budgetJobId: string;
  },
  tx?: TxQuery
): Promise<GrantEscrowBreakdown> {
  const query = <T,>(text: string, params?: unknown[]) =>
    tx ? tx.query<T>(text, params) : rawQuery<T>(text, params);
  const [row] = await query<EscrowTermsRow>(ESCROW_TERMS_SQL, [[grant.id], [grant.budgetJobId]]);
  return breakdownOf(row);
}

/**
 * grantEscrowBreakdown for many mandates in one statement, keyed by grant
 * id: a list of mandates reads each one's money without a round trip per
 * row. Every grant asked for is in the map.
 */
export async function grantEscrowBreakdowns(
  grants: Array<{ id: string; budgetJobId: string }>
): Promise<Map<string, GrantEscrowBreakdown>> {
  const out = new Map<string, GrantEscrowBreakdown>();
  if (grants.length === 0) return out;
  const rows = await rawQuery<EscrowTermsRow & { grant_id: string }>(ESCROW_TERMS_SQL, [
    grants.map((g) => g.id),
    grants.map((g) => g.budgetJobId),
  ]);
  const byId = new Map(rows.map((r) => [r.grant_id, r]));
  for (const g of grants) out.set(g.id, breakdownOf(byId.get(g.id)));
  return out;
}

export interface RegrantEdge {
  /** Null for a mandate in a private graph, which is shown as its owner chose and never by its id or title (constitution §VIII.5). */
  grant_id: string | null;
  title: string;
  owls: number;
  note: string | null;
  /** The stake a private graph's owner declared, where one funds this mandate and declared one. */
  stake?: string;
}

/** The mandates funding this one, and the ones it funds — for dashboards. */
export async function regrantEdges(grantId: string): Promise<{
  fundedBy: RegrantEdge[];
  fundsOut: RegrantEdge[];
}> {
  const rows = await rawQuery<{
    direction: string;
    grant_id: string;
    title: string;
    amount: number;
    note: string | null;
  }>(
    `SELECT 'in' AS direction, g.id AS grant_id,
            COALESCE(g.mandate->>'title', g.name) AS title,
            SUM(r.amount_micro_usd)::bigint AS amount,
            -- The note is read from the table, at the labels this reader holds.
            (SELECT MIN(n.note) FROM regrants n WHERE n.from_grant_id = g.id AND n.to_grant_id = $1) AS note
       FROM minerval_whole.regrant_money r JOIN grants g ON g.id = r.from_grant_id
      WHERE r.to_grant_id = $1
      GROUP BY g.id, g.mandate->>'title', g.name
     UNION ALL
     SELECT 'out', g.id, COALESCE(g.mandate->>'title', g.name),
            SUM(r.amount_micro_usd)::bigint,
            (SELECT MIN(n.note) FROM regrants n WHERE n.from_grant_id = $1 AND n.to_grant_id = g.id)
       FROM minerval_whole.regrant_money r JOIN grants g ON g.id = r.to_grant_id
      WHERE r.from_grant_id = $1
      GROUP BY g.id, g.mandate->>'title', g.name`,
    [grantId]
  );
  const edge = (r: (typeof rows)[number]): RegrantEdge => ({
    grant_id: r.grant_id,
    title: r.title,
    owls: microUsdToOwls(Number(r.amount)),
    note: r.note,
  });
  // A reader of a private graph's mandate sees it as any other; everyone sees that a private graph is behind this one.
  const { privateBackersOf } = await import("./public-funding-service.js");
  const unseen = await privateBackersOf(grantId, rows.filter((r) => r.direction === "in").map((r) => r.grant_id));
  return {
    fundedBy: [
      ...rows.filter((r) => r.direction === "in").map(edge),
      ...unseen.map((b): RegrantEdge => ({ grant_id: null, title: b.shown_as, owls: microUsdToOwls(b.micro_usd), note: null, ...(b.stake ? { stake: b.stake } : {}) })),
    ],
    fundsOut: rows.filter((r) => r.direction === "out").map(edge),
  };
}

export type RegrantResult =
  | { ok: true; regrantId: string; amountOwls: number; toGrantId: string }
  | {
      ok: false;
      code:
        | "SOURCE_NOT_FOUND"
        | "TARGET_NOT_FOUND"
        | "SELF_REGRANT"
        | "INSUFFICIENT_BUDGET"
        | "BAD_AMOUNT";
      message: string;
    };

/**
 * Move escrowed budget from one grant to another. The source must be
 * active with headroom; the target must be live (planning through active —
 * regranting into a mandate still being designed is the normal way to
 * spawn one). The target's budget job grows and resumes if it was paused
 * at its floor.
 */
export async function createRegrant(input: {
  fromGrantId: string;
  toGrantId: string;
  owls: number;
  note?: string;
}): Promise<RegrantResult> {
  if (!(input.owls > 0)) {
    return {
      ok: false,
      code: "BAD_AMOUNT",
      message: "Regrant a positive number of owls",
    };
  }
  if (input.fromGrantId === input.toGrantId) {
    return {
      ok: false,
      code: "SELF_REGRANT",
      message: "A mandate cannot regrant to itself",
    };
  }
  // One transaction under a per-source advisory lock: concurrent regrants
  // from the same mandate serialize on the headroom check, and the regrant
  // row and the target's budget credit land (or roll back) together.
  return withTransaction(async (tx) => {
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('regrant:' || $1, 0))`,
      [input.fromGrantId]
    );
    const [source] = await tx.query<{
      id: string;
      budget_job_id: string;
      budget_micro_usd: number;
      job_status: string;
    }>(
      `SELECT g.id, g.budget_job_id, j.budget_micro_usd, j.status AS job_status
         FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
        WHERE g.id = $1 AND g.status = 'active'`,
      [input.fromGrantId]
    );
    // The escrow itself must still be live: a settled job (cancelled,
    // completed, failed) has already refunded its unspent budget, so its
    // budget_micro_usd is no longer money the mandate holds.
    if (
      !source ||
      (source.job_status !== "running" && source.job_status !== "paused_budget")
    ) {
      return {
        ok: false as const,
        code: "SOURCE_NOT_FOUND" as const,
        message: "Source mandate not found or not active",
      };
    }

    const amountMicro = owlsToMicroUsd(input.owls);
    const committed = await grantCommittedMicroUsd(
      { id: source.id, budgetJobId: source.budget_job_id },
      tx
    );
    const headroom = Number(source.budget_micro_usd) - committed;
    if (amountMicro > headroom) {
      return {
        ok: false as const,
        code: "INSUFFICIENT_BUDGET" as const,
        message:
          `Regranting ${input.owls} owls exceeds the mandate's uncommitted ` +
          `budget (${microUsdToOwls(Math.max(0, headroom))} owls free)`,
      };
    }

    // Credit the target's job first, guarded on the grant still being live:
    // zero rows means no regrant happens at all (no orphan row counting
    // against the source for money that never reached anyone).
    const credited = await tx.query<{ grant_id: string }>(
      `UPDATE budget_jobs j
          SET budget_micro_usd = j.budget_micro_usd + $2,
              status = CASE WHEN j.status = 'paused_budget' THEN 'running'
                            ELSE j.status END,
              updated_at = now()
         FROM grants g
        WHERE g.id = $1 AND j.id = g.budget_job_id
          AND g.status IN ('planning', 'pending_approval', 'active')
          AND j.status IN ('running', 'paused_budget')
        RETURNING g.id AS grant_id`,
      [input.toGrantId, amountMicro]
    );
    if (credited.length === 0) {
      return {
        ok: false as const,
        code: "TARGET_NOT_FOUND" as const,
        message: "Target mandate not found or no longer live",
      };
    }
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO regrants (from_grant_id, to_grant_id, amount_micro_usd, note, sensitivity_label)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [source.id, input.toGrantId, amountMicro, input.note ?? null, currentLabel()]
    );
    return {
      ok: true as const,
      regrantId: row!.id,
      amountOwls: input.owls,
      toGrantId: input.toGrantId,
    };
  });
}

export type SpawnMandateResult =
  | { ok: true; grantId: string; regrantId: string }
  | Extract<RegrantResult, { ok: false }>;

/**
 * Spawn a NEW mandate funded by an existing one: a fresh grant in
 * 'planning', with its own budget job and its own Grantmaker (the
 * planning action the ledger opens for it), seeded entirely by a regrant.
 * This is how a mandate puts another agent in charge of a slice of its
 * work — the new mandate is a peer, separately fundable by anyone,
 * not a sub-unit.
 */
export async function spawnFundedMandate(input: {
  fromGrantId: string;
  title: string;
  objective: string;
  owls: number;
  note?: string;
  /** Where the mandate came from, when that changes how it starts (grants.mandate.origin). */
  origin?: string;
  /** How its funder is shown and whether it is directed in public, where that is not as its source mandate's (public-funding-service.ts). */
  shownAs?: { funderNamed: boolean; funderStake: string | null; directedInPublic: boolean };
}): Promise<SpawnMandateResult> {
  const [source] = await rawQuery<{
    id: string;
    funder_user_id: string;
    mandate: { funder_named?: boolean; funder_stake?: string | null } | null;
    directed_in_public: boolean;
  }>(
    `SELECT id, funder_user_id, mandate, directed_in_public FROM grants WHERE id = $1 AND status = 'active'`,
    [input.fromGrantId]
  );
  if (!source) {
    return {
      ok: false,
      code: "SOURCE_NOT_FOUND",
      message: "Source mandate not found or not active",
    };
  }
  // The new grant starts with an EMPTY budget job; the regrant below is
  // its entire initial funding, so a failed regrant leaves nothing live.
  const [job] = await rawQuery<{ id: string }>(
    `INSERT INTO budget_jobs (user_id, kind, budget_micro_usd, status, sensitivity_label)
     VALUES ($1, 'grant', 0, 'running', $2)
     RETURNING id`,
    [source.funder_user_id, currentLabel()]
  );
  const mandate = {
    title: input.title,
    objective: input.objective,
    scope_claim_id: null,
    scope_query: null,
    plan: null,
    expected_cost_owls: input.owls,
    notes: input.note ?? null,
    ...(input.origin ? { origin: input.origin } : {}),
    // Its money is the source mandate's, so its funder disclosure is too.
    ...(input.shownAs
      ? { funder_named: input.shownAs.funderNamed, funder_stake: input.shownAs.funderStake }
      : source.mandate?.funder_named !== undefined
      ? { funder_named: source.mandate.funder_named, funder_stake: source.mandate.funder_stake ?? null }
      : {}),
  };
  const [grant] = await rawQuery<{ id: string }>(
    // A spawned mandate is directed in public as its source is: one made
    // under the promise that its funder's words were private hands on what
    // its Grantmaker drew from them, and keeps the promise.
    `INSERT INTO grants
       (funder_user_id, budget_job_id, name, policy, status, mandate, sensitivity_label, directed_in_public)
     VALUES ($1, $2, $3, 'agent', 'planning', $4::jsonb, $5, $6)
     RETURNING id`,
    [source.funder_user_id, job!.id, input.title, JSON.stringify(mandate), currentLabel(), input.shownAs?.directedInPublic ?? source.directed_in_public]
  );
  const regranted = await createRegrant({
    fromGrantId: source.id,
    toGrantId: grant!.id,
    owls: input.owls,
    note: input.note,
  });
  if (!regranted.ok) {
    await rawQuery(`DELETE FROM grants WHERE id = $1`, [grant!.id]);
    await rawQuery(`DELETE FROM budget_jobs WHERE id = $1`, [job!.id]);
    return regranted;
  }
  // The new mandate's planning pass opens now, not at the next sweep.
  const { openMandateFirstSitting } = await import("./action-service.js");
  await openMandateFirstSitting(grant!.id);
  return { ok: true, grantId: grant!.id, regrantId: regranted.regrantId };
}
