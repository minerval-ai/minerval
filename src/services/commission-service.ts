/**
 * Commissions: paying for a run whole, at a budget the payer chooses.
 *
 * Every piece of graph work is an agent run, and a run happens when someone
 * commissions it: decides it is worth doing, sets the budget it should have
 * to be done properly (what the work needs, with the costing skill's
 * figures read as a floor), and pays that budget in full. The row runs as soon as it has
 * the commission, its agent is told the budget, and whatever the run does not
 * spend goes back to whoever paid when it settles (action-service.ts,
 * completeAction).
 *
 * A commission is an allocation (action_allocations) with commissioned_by
 * set, pinned to the tier its payer chose. So the money paths the ledger
 * already enforces (escrow headroom, metered consumption, overage, refunds
 * of unspent budget, a person's balance guard) hold for commissions too.
 *
 * Three kinds of payer:
 *  - a mandate: its money, within its pace (counted as what is spent
 *    or still held by running work, allocationDayUseSql) and its escrow;
 *  - a person: their owls, debited behind the balance guard;
 *  - a running agent, paying from its own budget: the amount moves from the
 *    allocations paying for that run onto the new one, so the money keeps its
 *    payer (a mandate's stays the mandate's, a person's the person's) and
 *    parent_action_id records the chain a petition is later routed along.
 */
import { publicGraphJudges, publicWorkMessageForAgent } from "./mirrored-node-service.js";
import { currentLabel } from "../llm/usage-context.js";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { ASSESS_GROUP, ensureAssessActions, joinFaultWait } from "./action-service.js";
import { slotColumnSql } from "./steward-lease.js";
import { committerFor, paceRefusal, paceRoom, type PaceCommitter } from "./pace-service.js";
import { enqueueSteward, type StewardMessage } from "./queue-service.js";
import type { MessageSender } from "./inbox-service.js";
import { microUsdToOwls } from "./owl.js";
import { requestQuoteNote } from "./request-service.js";
import { stewardPark, stewardParkNote, type StewardPark } from "./steward-park-reason.js";
import { faultWaitSentence, type FaultWait } from "./deployment-fault.js";
import { mergedAliasRefusal } from "./claim-alias-service.js";
import { lookoutOfBudgetGroup, NODE_FUND_PREFIX } from "./node-fund-group.js";
import { RESEARCHER_KINDS, RESEARCHER_PAUSED_NOTE, researcherOffMessage, researcherState } from "./researcher-availability.js";

export type CommissionPayer =
  | { kind: "grant"; grantId: string }
  | { kind: "user"; userId: string }
  /** A running agent paying from its own budget: the action it is running. */
  | { kind: "run"; actionId: string }
  /**
   * Money kept on a group with no ledger row: a node's own fund
   * (node-fund-service.ts), drawn on by its Steward, or a lookout's
   * delegated budget (lookout-budget-service.ts), paying for its runs.
   * `group` is the group. Money drawn from it records the group, so
   * what the run it pays for leaves unspent goes back there.
   */
  | { kind: "node_fund"; group: string };

export type CommissionTier = "standard" | "strong";

export interface CommissionInput {
  payer: CommissionPayer;
  /** The node whose Steward pass to pay for. */
  claimId: string;
  budgetMicroUsd: number;
  tier?: CommissionTier;
  /** What the run's agent reads: the question to look at, not the answer wanted. */
  brief: string;
  /** Why it is worth the money, for the public record. */
  reason?: string;
  /** Who commissioned it: an agent role, or 'person'. */
  commissionedBy: string;
  /** The lookout placing it, recorded on the allocation (action_allocations.lookout_id). */
  lookoutId?: string;
  /** How the brief reaches the node's inbox. */
  message?: { trigger: StewardMessage["trigger"]; sender?: MessageSender };
  /**
   * What to do when the node already has a pass commissioned or running.
   * "brief" (the default) sends the brief to its inbox at no cost; "leave"
   * sends nothing, for a caller that asks again on a schedule (a plan
   * item's standing order, retried each sweep) and would otherwise post the
   * same message every time.
   */
  ifLive?: "brief" | "leave";
}

/**
 * Set when the node was parked ('error') as it was commissioned (#846): the
 * Steward does not retry a park on its own, so this commission is the retry,
 * and `note` says so in words for whoever paid. Every caller that reports a
 * commission to an agent or a person passes the note on.
 */
export type CommissionedPark = StewardPark & { note: string };

/**
 * Set when the work commissioned cannot start yet because a platform fault
 * is stopping its kind of work (#971, deployment-fault.ts): the commission
 * is placed and waits with the rest, and `note` says so, with what happens
 * to its budget meanwhile. Passed on to whoever paid, as a park's note is.
 */
export type CommissionedWait = FaultWait & { note: string };

const waitNote = (w: FaultWait): CommissionedWait => ({
  ...w,
  note: `This work is placed but not starting yet: it is ${faultWaitSentence(w)}.`,
});

/** A commission placed while the operator has paused the Researcher: it waits, held (researcher-availability.ts). */
export type ResearcherPausedWait = { reason: "researcher_paused"; note: string };
const RESEARCHER_PAUSED_WAIT: ResearcherPausedWait = { reason: "researcher_paused", note: RESEARCHER_PAUSED_NOTE };

/** The notes a commission's payer must read (a park's, a wait's), as one string; "" when there are none. */
export function commissionNoteText(res: { parked?: { note: string }; waiting?: { note: string } }): string {
  return [res.parked?.note, res.waiting?.note].filter(Boolean).map((n) => ` ${n}`).join("");
}

/** The same notes as a `note` field for a structured result, or nothing. */
export function commissionNoteField(res: { parked?: { note: string }; waiting?: { note: string } }): { note?: string } {
  const text = commissionNoteText(res).trim();
  return text ? { note: text } : {};
}

export type CommissionResult =
  | {
      ok: true;
      status: "commissioned";
      allocationId: string;
      actionId: string;
      budgetMicroUsd: number;
      tier: CommissionTier;
      parked?: CommissionedPark;
      waiting?: CommissionedWait;
    }
  | {
      ok: true;
      /** The node already has a pass commissioned or running: the brief went to its inbox, at no cost. */
      status: "already_commissioned";
      actionId: string;
      /** The tier of the pass already paid for. */
      tier: CommissionTier;
      ageMinutes: number;
      parked?: CommissionedPark;
    }
  | {
      ok: false;
      code:
        | "BAD_AMOUNT"
        | "PUBLIC_GRAPH_NODE"
        | "NOT_FOUND"
        | "OVER_PACE"
        | "OVER_ESCROW"
        | "INSUFFICIENT_OWLS"
        | "OVER_RUN_BUDGET"
        /** More than a node's fund holds (node-fund-service.ts). */
        | "OVER_NODE_FUND"
        | "PAYER_INACTIVE"
        /** The Researcher, which carries the work out, is switched off here (researcher-availability.ts). */
        | "RESEARCHER_OFF"
        /** A tier asked for that is not the named row's (#1820). */
        | "WRONG_TIER"
        /** An audit whose subject is the mandate whose money it would be (§VI.3). */
        | "RECUSED";
      message: string;
      /**
       * OVER_PACE or OVER_ESCROW from a mandate: what the binding bound (the
       * pace's window, the reserve or the escrow) had left when the
       * commission was refused, so a caller placing several (a plan's
       * standing orders) can tell which of the rest would fit.
       */
      roomMicroUsd?: number;
    };


interface LiveRow {
  action_id: string;
  variant: string;
  status: string;
  commissioned_at: string | null;
}

type Query = <T>(text: string, params?: unknown[]) => Promise<T[]>;

/**
 * The work already paid for in one exclusion group: a row of it running, or
 * a live commission anywhere in it, on whichever variant. A group is an
 * exclusive set (one of its variants runs, and that run closes the others),
 * so a commission on any variant is the group's commission: a second payer
 * on a sibling variant would hold money against a run that can never happen
 * (#849). The row's own status is not asked. A commission left on a group
 * the executor retired (its node was not queued) still pays for the node's
 * next pass, and a caller that finds it queues the node instead of paying
 * twice.
 */
async function groupLive(q: Query, group: string): Promise<LiveRow | null> {
  const [row] = await q<LiveRow>(
    `SELECT a.id AS action_id, a.variant, a.status,
            (SELECT MAX(al.created_at) FROM minerval_whole.allocation_money al
              WHERE al.exclusion_group = $1
                AND al.released_at IS NULL
                AND al.spent_micro_usd < al.amount_micro_usd) AS commissioned_at
       FROM actions a
      WHERE a.exclusion_group = $1
        AND (a.status = 'running'
             OR EXISTS (SELECT 1 FROM minerval_whole.allocation_money al
                         WHERE al.exclusion_group = $1
                           AND al.released_at IS NULL
                           AND al.commissioned_by IS NOT NULL
                           AND al.spent_micro_usd < al.amount_micro_usd
                           AND (al.action_id IS NULL OR al.action_id = a.id)))
      ORDER BY (a.status = 'running') DESC
      LIMIT 1`,
    [group]
  );
  return row ?? null;
}

/** A node's pass that already has money behind it, or is running. */
export async function liveNodeCommission(claimId: string): Promise<LiveRow | null> {
  return groupLive(rawQuery, ASSESS_GROUP(claimId));
}

/** The work of a ledger row's group that already has money behind it, or is running. */
export async function liveRowCommission(actionId: string): Promise<LiveRow | null> {
  const [row] = await rawQuery<{ exclusion_group: string }>(`SELECT exclusion_group FROM actions WHERE id::text = $1`, [actionId]);
  return row ? groupLive(rawQuery, row.exclusion_group) : null;
}

/** The variant row a commission pins to. */
async function variantRow(claimId: string, tier: CommissionTier): Promise<{ id: string; variant: CommissionTier } | null> {
  const rows = await rawQuery<{ id: string; variant: string }>(
    `SELECT id, variant FROM actions
      WHERE exclusion_group = $1 AND status = 'open' AND variant IN ('standard', 'strong')`,
    [ASSESS_GROUP(claimId)]
  );
  const want = rows.find((r) => r.variant === tier) ?? rows.find((r) => r.variant === "standard");
  return want ? { id: want.id, variant: want.variant as CommissionTier } : null;
}

/**
 * Pay for one node's Steward pass whole. When the node already has a pass
 * commissioned or running, nothing is charged: the brief joins its inbox and
 * the result says so.
 */
export async function commissionNodePass(input: CommissionInput): Promise<CommissionResult> {
  const budget = Math.round(input.budgetMicroUsd);
  if (!(budget > 0)) {
    return { ok: false, code: "BAD_AMOUNT", message: "A commission needs a budget above zero." };
  }
  // A pass on a mirrored node at its own label is the public graph's to
  // run (mirrored-node-service.ts): refused before anything is placed.
  if (await publicGraphJudges(input.claimId)) {
    return { ok: false, code: "PUBLIC_GRAPH_NODE", message: publicWorkMessageForAgent() };
  }
  const [claim] = await rawQuery<{
    id: string;
    steward_state: string;
    steward_error_reason: string | null;
    stewarded_at: Date | null;
    steward_attempts: number;
  }>(
    `SELECT c.id, ${slotColumnSql("steward_state", "c")} AS steward_state,
            ${slotColumnSql("steward_error_reason", "c")} AS steward_error_reason,
            ${slotColumnSql("stewarded_at", "c")} AS stewarded_at,
            ${slotColumnSql("steward_attempts", "c")} AS steward_attempts
       FROM claims c WHERE c.id = $1 AND c.state = 'active'`,
    [input.claimId]
  );
  if (!claim) {
    // A merged node names its survivor (#884).
    const merged = await mergedAliasRefusal(input.claimId);
    return { ok: false, code: "NOT_FOUND", message: merged?.message ?? "No active node has that id." };
  }
  // A parked node: this commission is its retry, and the payer is told (#846).
  let parked: { parked?: CommissionedPark } = {};
  if (claim.steward_state === "error") {
    const park = stewardPark({
      reason: claim.steward_error_reason,
      since: claim.stewarded_at,
      attempts: claim.steward_attempts,
    });
    parked = { parked: { ...park, note: stewardParkNote(park) } };
  }

  const message = input.message ?? { trigger: "mandate_plan" as const };
  const group = ASSESS_GROUP(input.claimId);

  // Already paid for: the brief joins the node's inbox at no cost, which
  // also queues the node. (A retired row's money comes back when it closes,
  // #1045, so what is found here is a live commission, not a stranded one.)
  const already = async (live: LiveRow): Promise<CommissionResult> => {
    if (input.ifLive !== "leave") {
      await enqueueSteward({
        claimId: input.claimId,
        trigger: message.trigger,
        context: input.brief,
        sender: message.sender,
        // The pass already paid for is the parked node's retry (#846).
        unpark: true,
      });
    }
    const age = live.commissioned_at
      ? Math.max(0, Math.round((Date.now() - new Date(live.commissioned_at).getTime()) / 60_000))
      : 0;
    return { ok: true, status: "already_commissioned", actionId: live.action_id, tier: live.variant === "strong" ? "strong" : "standard", ageMinutes: age, ...parked };
  };

  const live = await groupLive(rawQuery, group);
  if (live) return already(live);

  await ensureAssessActions(input.claimId);
  const row = await variantRow(input.claimId, input.tier ?? "standard");
  if (!row) return { ok: false, code: "NOT_FOUND", message: "The node has no open pass to commission." };

  const placed = await placeExclusive({
    group,
    actionId: row.id,
    claimId: input.claimId,
    payer: input.payer,
    budget,
    commissionedBy: input.commissionedBy,
    brief: input.brief,
    reason: input.reason ?? null,
    lookoutId: input.lookoutId,
  });
  // Another payer's commission landed between the look above and the lock.
  if ("live" in placed) return already(placed.live);
  if (!placed.ok) return placed;

  // The brief is the pass's message, marked paid, and the node becomes a
  // candidate the executor will run now that it is commissioned.
  await enqueueSteward({
    claimId: input.claimId,
    trigger: message.trigger,
    context: input.brief,
    sender: message.sender,
    paid: true,
  });
  const wait = await joinFaultWait(row.id).catch(() => null);
  return {
    ok: true,
    status: "commissioned",
    allocationId: placed.allocationId,
    actionId: row.id,
    budgetMicroUsd: budget,
    tier: row.variant,
    ...parked,
    ...(wait ? { waiting: waitNote(wait) } : {}),
  };
}

/**
 * Pay for any open row on the ledger whole: an ingest, a curation, an audit,
 * work on a request, a formalization. Work already paid for or running is
 * left as it is, and that is asked of the row's whole exclusion group, since
 * one run closes every variant in it. A node's assess or reassess row is a
 * Steward pass, and goes through commissionNodePass at the row's tier: the
 * pass needs its node queued to run, and a commission placed on the row
 * alone sat on a row the executor retired, its money held (#849).
 */
export async function commissionAction(input: {
  payer: CommissionPayer;
  actionId: string;
  budgetMicroUsd: number;
  brief?: string | null;
  reason?: string | null;
  commissionedBy: string;
  /** The lookout placing it (CommissionInput.lookoutId). */
  lookoutId?: string;
  /**
   * The tier the caller asked for, if it named one. The work runs on the
   * row's own tier, so another is refused rather than dropped (#1820).
   */
  tier?: CommissionTier;
  /** For a Steward pass: how the brief reaches the node's inbox. */
  message?: CommissionInput["message"];
}): Promise<
  | {
      ok: true;
      status: "commissioned";
      allocationId: string;
      kind: string;
      /** For a Steward pass, its node; null for any other work. */
      nodeId: string | null;
      /** For a Steward pass, the tier it runs on. */
      tier?: CommissionTier;
      /**
       * For the full work on a request (#885): what it is quoted at, and
       * what the payer is told about its budget against that quote. Every
       * caller passes the note on in its own result.
       */
      quote?: { quoteMicroUsd: number; underQuote: boolean; note: string };
      /**
       * The work cannot start yet: a platform fault (CommissionedWait), or
       * the operator has paused the Researcher that carries it out (#1338).
       */
      waiting?: CommissionedWait | ResearcherPausedWait;
    }
  | { ok: true; status: "already_commissioned"; kind: string; nodeId: string | null; tier?: CommissionTier }
  | Extract<CommissionResult, { ok: false }>
> {
  const budget = Math.round(input.budgetMicroUsd);
  if (!(budget > 0)) return { ok: false, code: "BAD_AMOUNT", message: "A commission needs a budget above zero." };
  const [row] = await rawQuery<{
    id: string;
    kind: string;
    exclusion_group: string;
    claim_id: string | null;
    status: string;
    variant: string;
    target_ref: string | null;
    cost_est_micro_usd: string;
  }>(
    `SELECT a.id, a.kind, a.exclusion_group, a.claim_id, a.status, a.variant, a.target_ref, a.cost_est_micro_usd
       FROM actions a WHERE a.id = $1`,
    [input.actionId]
  );
  if (!row) return { ok: false, code: "NOT_FOUND", message: "No ledger row has that id." };
  const isPass = (row.kind === "assess" || row.kind === "reassess") && row.claim_id !== null;
  // "standard" on work that has no tiers asks for nothing it will not get.
  if (input.tier && input.tier !== row.variant && (isPass || input.tier === "strong")) {
    return {
      ok: false,
      code: "WRONG_TIER",
      message: isPass
        ? `That row is the node's ${row.variant} pass, and this asks for the ${input.tier} tier. Nothing was commissioned. ` +
          `Name the node (${row.claim_id}) as target with tier ${input.tier}, or leave tier out to commission the ${row.variant} pass.`
        : `That ${row.kind} has no strong tier to commission. Nothing was commissioned. Leave tier out to commission it as it is.`,
    };
  }
  // Work only the Researcher carries out is not sold while it is off: a
  // commission buys a run that starts at once (#1338).
  const researcher = RESEARCHER_KINDS.includes(row.kind) ? await researcherState() : null;
  if (researcher === "off") return { ok: false, code: "RESEARCHER_OFF", message: researcherOffMessage(row.kind) };
  // A Steward pass, named by its row. A row the sweep retired because its
  // node was not queued (cancelled) is the same ask: commissioning queues
  // the node and reopens the row. A finished row's pass has run.
  if (
    (row.kind === "assess" || row.kind === "reassess") &&
    row.claim_id &&
    ["open", "running", "cancelled"].includes(row.status)
  ) {
    const res = await commissionNodePass({
      payer: input.payer,
      claimId: row.claim_id,
      budgetMicroUsd: budget,
      tier: row.variant === "strong" ? "strong" : "standard",
      brief: input.brief?.trim() || "A pass on this node was commissioned.",
      reason: input.reason ?? undefined,
      commissionedBy: input.commissionedBy,
      lookoutId: input.lookoutId,
      message: input.message,
    });
    if (!res.ok) return res;
    return res.status === "commissioned"
      ? {
          ok: true,
          status: "commissioned",
          allocationId: res.allocationId,
          kind: row.kind,
          nodeId: row.claim_id,
          tier: res.tier,
          ...(res.waiting ? { waiting: res.waiting } : {}),
        }
      : { ok: true, status: "already_commissioned", kind: row.kind, nodeId: row.claim_id, tier: res.tier };
  }
  // No mandate pays for an audit of itself (§VI.3), whoever places the
  // money: the mandate, a run its money pays for, or a node's fund holding
  // a share of it.
  if (row.kind === "audit" && row.target_ref) {
    const recused = await auditSubjectPays(row.target_ref, input.payer);
    if (recused) return { ok: false, code: "RECUSED", message: recused };
  }
  if (await groupLive(rawQuery, row.exclusion_group)) {
    return { ok: true, status: "already_commissioned", kind: row.kind, nodeId: null };
  }
  if (row.status !== "open") {
    return { ok: false, code: "NOT_FOUND", message: `That row is ${row.status}; only open work can be commissioned.` };
  }
  const placed = await placeExclusive({
    group: row.exclusion_group,
    actionId: row.id,
    claimId: row.claim_id,
    payer: input.payer,
    budget,
    commissionedBy: input.commissionedBy,
    brief: input.brief ?? null,
    reason: input.reason ?? null,
    lookoutId: input.lookoutId,
  });
  if ("live" in placed) return { ok: true, status: "already_commissioned", kind: row.kind, nodeId: null };
  if (!placed.ok) return placed;
  // A request's full row costs the request's budget, its quote. The budget
  // stays the payer's choice (action-service.ts actionBudgetMicroUsd), so a
  // commission below it is placed; the payer is told, here, for every path.
  const quoteMicroUsd = Number(row.cost_est_micro_usd) || 0;
  const quote =
    row.kind === "request" && row.variant === "full" && row.target_ref && quoteMicroUsd > 0
      ? { quoteMicroUsd, ...(await requestQuoteNote({ requestId: row.target_ref, budgetMicroUsd: budget, quoteMicroUsd })) }
      : undefined;
  const wait = researcher === "paused" ? RESEARCHER_PAUSED_WAIT : await joinFaultWait(row.id).then((w) => (w ? waitNote(w) : null)).catch(() => null);
  return {
    ok: true,
    status: "commissioned",
    allocationId: placed.allocationId,
    kind: row.kind,
    nodeId: null,
    ...(quote ? { quote } : {}),
    ...(wait ? { waiting: wait } : {}),
  };
}

/**
 * Why `payer` may not pay for the audit run `auditRunId`, or null: the audit's
 * subject is a mandate (audit_runs.subject_grant_id) and the money would be
 * that mandate's.
 */
async function auditSubjectPays(auditRunId: string, payer: CommissionPayer): Promise<string | null> {
  const [run] = await rawQuery<{ subject_grant_id: string | null }>(
    `SELECT subject_grant_id FROM audit_runs WHERE id::text = $1`,
    [auditRunId]
  );
  const subject = run?.subject_grant_id;
  if (!subject) return null;
  const refusal = "No mandate pays for an audit of itself, and this audit's subject is the mandate whose money this is.";
  if (payer.kind === "grant") return payer.grantId === subject ? refusal : null;
  if (payer.kind === "user") return null;
  const [share] = await rawQuery<{ n: number }>(
    payer.kind === "node_fund"
      ? `SELECT 1 AS n FROM minerval_whole.allocation_money
          WHERE exclusion_group = $1 AND action_id IS NULL AND released_at IS NULL AND grant_id = $2 LIMIT 1`
      : `SELECT 1 AS n FROM minerval_whole.allocation_money al JOIN actions a ON a.id = $1
          WHERE al.exclusion_group = a.exclusion_group AND al.released_at IS NULL AND al.grant_id = $2 LIMIT 1`,
    [payer.kind === "node_fund" ? payer.group : payer.actionId, subject]
  );
  return share ? refusal : null;
}

type Placed = { ok: true; allocationId: string } | Extract<CommissionResult, { ok: false }>;

/**
 * Place one commission on a ledger row, behind the payer's own guard: a
 * mandate's per-mandate lock (the allocator's), a person's balance lock, or
 * the paying run's allocations held FOR UPDATE.
 */
export async function placeCommission(input: PlaceInput): Promise<Placed> {
  // Not exclusive, so never "live": more money on work already paid for (a
  // granted petition's top-up, a paused session's held grant).
  return place(input, false) as Promise<Placed>;
}

/**
 * Place a fresh commission, unless the group already has one or is running:
 * the check commissionNodePass and commissionAction make before they call,
 * made again behind a lock on the group, so two payers who looked at the
 * same moment do not both pay for one run.
 */
function placeExclusive(input: PlaceInput): Promise<Placed | { ok: false; live: LiveRow }> {
  return place(input, true);
}

interface PlaceInput {
  group: string;
  /** The row it pays for; null for money placed on a group as a whole (a node's fund). */
  actionId: string | null;
  claimId: string | null;
  payer: CommissionPayer;
  budget: number;
  commissionedBy: string;
  brief: string | null;
  reason: string | null;
  /**
   * Who the money counts as committed by, for the reserve (pace-service.ts).
   * Defaults from commissionedBy. A granted petition passes "grantmaker":
   * its decision was checked against the reserve when it was made.
   */
  committer?: PaceCommitter;
  /** The lookout placing it, for a mandate payer (CommissionInput.lookoutId). */
  lookoutId?: string;
}

async function place(input: PlaceInput, exclusive: boolean): Promise<Placed | { ok: false; live: LiveRow }> {
  const { payer, budget } = input;
  const owls = (micro: number) => microUsdToOwls(micro);
  // Taken after the payer's own lock in every path, so the order is fixed.
  const liveInGroup = async (tx: TxQuery): Promise<LiveRow | null> => {
    if (!exclusive) return null;
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('commission-group:' || $1, 0))`, [input.group]);
    return groupLive((text, params) => tx.query(text, params), input.group);
  };

  if (payer.kind === "grant") {
    return withTransaction(async (tx) => {
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('mandate-allocator:' || $1, 0))`,
        [payer.grantId]
      );
      const live = await liveInGroup(tx);
      if (live) return { ok: false, live } as const;
      const [g] = await tx.query<{ status: string; job_status: string }>(
        `SELECT g.status, j.status AS job_status
           FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
          WHERE g.id = $1`,
        [payer.grantId]
      );
      if (!g || g.status !== "active" || g.job_status !== "running") {
        return { ok: false, code: "PAYER_INACTIVE", message: "The paying mandate is not active." } as const;
      }
      // The pace, the reserve and the escrow, in one reading (pace-service.ts).
      const room = await paceRoom(payer.grantId, input.committer ?? committerFor(input.commissionedBy), tx);
      if (!room || budget > room.availableMicroUsd) {
        return {
          ok: false,
          code: room && room.binding === "escrow" ? "OVER_ESCROW" : "OVER_PACE",
          message: room ? paceRefusal(room, budget) : "The paying mandate is not active.",
          // What the binding bound has left: a standing order turned away
          // for it tells the plan's later orders what fits (standing-order-service.ts).
          roomMicroUsd: Math.max(0, room?.availableMicroUsd ?? 0),
        } as const;
      }
      const [row] = await tx.query<{ id: string }>(
        // A mandate holds one live placement per row (uq_action_allocations_
        // live_placement): more money from it on the same row, a granted
        // petition's top-up, adds to that placement.
        `INSERT INTO action_allocations
           (exclusion_group, action_id, claim_id, grant_id, amount_micro_usd,
            commissioned_by, brief, reason, sensitivity_label, lookout_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (grant_id, exclusion_group, (COALESCE(action_id::text, '')), (COALESCE(fund_group, '')))
           WHERE released_at IS NULL AND grant_id IS NOT NULL AND spent_micro_usd < amount_micro_usd
         DO UPDATE SET amount_micro_usd = action_allocations.amount_micro_usd + EXCLUDED.amount_micro_usd
         RETURNING id`,
        [input.group, input.actionId, input.claimId, payer.grantId, budget, input.commissionedBy, input.brief, input.reason, currentLabel(), input.lookoutId ?? null]
      );
      return { ok: true, allocationId: row!.id } as const;
    });
  }

  if (payer.kind === "user") {
    const { withOwlBalanceLock } = await import("./owl-ledger-service.js");
    const id = await withOwlBalanceLock(payer.userId, async (tx) => {
      const live = await liveInGroup(tx);
      if (live) return { live };
      const debit = await tx.query<{ id: string }>(
        `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, claim_id)
         SELECT $1, $2, 'claim_contribution', $3
          WHERE (SELECT COALESCE(SUM(amount_micro_usd), 0) FROM owl_ledger WHERE user_id = $1) >= $4
         RETURNING id`,
        [payer.userId, -budget, input.claimId, budget]
      );
      if (debit.length === 0) return null;
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO action_allocations
           (exclusion_group, action_id, claim_id, user_id, amount_micro_usd,
            commissioned_by, brief, reason, sensitivity_label)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [input.group, input.actionId, input.claimId, payer.userId, budget, input.commissionedBy, input.brief, input.reason, currentLabel()]
      );
      return row!.id;
    });
    if (!id) {
      return { ok: false, code: "INSUFFICIENT_OWLS", message: `A budget of ${owls(budget)} owls is more than your balance.` };
    }
    if (typeof id !== "string") return { ok: false, live: id.live };
    return { ok: true, allocationId: id };
  }

  // A running agent paying from its own budget, or a node's fund paying:
  // move the amount from the allocations that hold it onto the new one,
  // payer by payer, so the money keeps its payer.
  return withTransaction(async (tx) => {
    const live = await liveInGroup(tx);
    if (live) return { ok: false, live } as const;
    const fund = payer.kind === "node_fund";
    const fundGroup = payer.kind === "node_fund" ? payer.group : null;
    // Money placed into a node's fund is the fund's own: it records no fund
    // to return to (it is already there). Money placed into a lookout's
    // budget from a node's fund records the fund, where it goes back when
    // the budget is refunded (lookout-budget-service.ts).
    const intoNodeFund = input.group.startsWith(NODE_FUND_PREFIX);
    const sources = await tx.query<{
      id: string; grant_id: string | null; user_id: string | null; unspent: number; created_at: Date;
      fund_group: string | null;
    }>(
      fund
        ? // The fund's rows (node-fund-service.ts), less a
          // mandate's that has since closed: its money is not the fund's to
          // spend any more.
          `SELECT al.id, al.grant_id, al.user_id, al.created_at, al.fund_group,
                  (al.amount_micro_usd - al.spent_micro_usd)::bigint AS unspent
             FROM minerval_whole.allocation_money al
            WHERE al.exclusion_group = $1
              AND al.action_id IS NULL
              AND al.released_at IS NULL
              AND al.spent_micro_usd < al.amount_micro_usd
              AND (al.grant_id IS NULL
                   OR EXISTS (SELECT 1 FROM grants g WHERE g.id = al.grant_id AND g.status = 'active'))
            ORDER BY al.created_at
            FOR UPDATE OF al`
        : `SELECT al.id, al.grant_id, al.user_id, al.created_at, al.fund_group,
                  (al.amount_micro_usd - al.spent_micro_usd)::bigint AS unspent
             FROM minerval_whole.allocation_money al
             JOIN actions a ON a.id = $1
            WHERE al.exclusion_group = a.exclusion_group
              AND al.released_at IS NULL
              AND (al.action_id IS NULL OR al.action_id = a.id)
              AND al.spent_micro_usd < al.amount_micro_usd
            ORDER BY al.created_at
            FOR UPDATE OF al`,
      [fund ? fundGroup : payer.actionId]
    );
    const available = sources.reduce((s, r) => s + Number(r.unspent), 0);
    if (available < budget) {
      return {
        ok: false,
        code: fund ? "OVER_NODE_FUND" : "OVER_RUN_BUDGET",
        message: fund
          ? `${owls(budget)} owls is more than ${fundGroup && lookoutOfBudgetGroup(fundGroup) ? "the lookout's budget" : "the node's fund"} holds (${owls(available)} owls).`
          : `A budget of ${owls(budget)} owls is more than the paying run holds (${owls(available)} owls).`,
        roomMicroUsd: available,
      } as const;
    }
    let left = budget;
    let first: string | null = null;
    for (const src of sources) {
      if (left <= 0) break;
      const take = Math.min(left, Number(src.unspent));
      if (take <= 0) continue;
      // A source moved whole is released (nothing of it is left to cover the
      // paying run, and its money now sits on the new row); a partial move
      // lowers its amount. Either way the payer's committed total is unchanged.
      if (take === Number(src.unspent)) {
        await tx.query(
          `UPDATE minerval_whole.allocation_money
              SET amount_micro_usd = CASE WHEN spent_micro_usd > 0 THEN spent_micro_usd ELSE amount_micro_usd END,
                  released_at = now()
            WHERE id = $1`,
          [src.id]
        );
      } else {
        await tx.query(
          `UPDATE minerval_whole.allocation_money SET amount_micro_usd = amount_micro_usd - $2 WHERE id = $1`,
          [src.id, take]
        );
      }
      // Money drawn from a fund keeps the time it was placed: its funder's
      // pace counted it when the Steward put it up, and a run it pays for
      // weeks later is not a new placement in that funder's window.
      // Where unspent money goes when the new row settles: drawn from a
      // node's fund, back to that fund; moved from a run that was paid from
      // one, to the same fund, down the chain.
      const returnTo = intoNodeFund ? null : payer.kind === "node_fund" ? payer.group : payer.kind === "run" ? src.fund_group : null;
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO action_allocations
           (exclusion_group, action_id, claim_id, grant_id, user_id, amount_micro_usd,
            commissioned_by, brief, reason, parent_action_id, sensitivity_label, lookout_id, created_at, fund_group)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::timestamptz, now()), $14)
         ON CONFLICT (grant_id, exclusion_group, (COALESCE(action_id::text, '')), (COALESCE(fund_group, '')))
           WHERE released_at IS NULL AND grant_id IS NOT NULL AND spent_micro_usd < amount_micro_usd
         DO UPDATE SET amount_micro_usd = action_allocations.amount_micro_usd + EXCLUDED.amount_micro_usd
         RETURNING id`,
        [input.group, input.actionId, input.claimId, src.grant_id, src.user_id, take,
         input.commissionedBy, input.brief, input.reason, fund ? null : payer.actionId, currentLabel(),
         input.lookoutId ?? null, fund ? src.created_at : null, returnTo]
      );
      first ??= row!.id;
      left -= take;
    }
    return { ok: true, allocationId: first! } as const;
  });
}

/**
 * Who is ultimately paying for the running work: the mandate or person behind
 * its money, not the run itself. A paused session's resumption is
 * commissioned from them (session-service.ts).
 */
export async function originalPayer(): Promise<CommissionPayer | null> {
  const { getUsageContext } = await import("../llm/usage-context.js");
  const funding = getUsageContext().passBudget?.funding;
  if (!funding) return null;
  if (funding.actionId) {
    const [row] = await rawQuery<{ grant_id: string | null; user_id: string | null }>(
      `SELECT grant_id, user_id FROM minerval_whole.allocation_money
        WHERE action_id = $1 OR exclusion_group = (SELECT exclusion_group FROM actions WHERE id = $1)
        ORDER BY amount_micro_usd DESC LIMIT 1`,
      [funding.actionId]
    );
    if (row?.grant_id) return { kind: "grant", grantId: row.grant_id };
    if (row?.user_id) return { kind: "user", userId: row.user_id };
  }
  if (funding.grantId) return { kind: "grant", grantId: funding.grantId };
  if (funding.userId) return { kind: "user", userId: funding.userId };
  return null;
}
