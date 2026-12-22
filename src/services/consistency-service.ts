/**
 * Consistency sweeps (#330; docs/allocation.md, "Consistency sweeps").
 *
 * The constitution asks for it (§III.3): the graph's assessments
 * must cohere, and periodic sweeps hunt for incoherence. The incoherence
 * worth hunting is rarely two verdicts flatly opposed; it is reasoning in
 * one assessment that conflicts with reasoning in a neighbor's, evidence
 * recorded under one claim that another's assessment never weighed, a
 * verdict that is not a defensible function of what it rests on. Finding
 * that takes reading, so the Consistency Checker is an agent that reads a
 * partition of the graph; there is no mechanical pre-filter. This module
 * is the MECHANISM around it, in the ledger's sense:
 *
 *   - sweep bookkeeping (consistency_sweeps): which partition of the graph
 *     a sweep covered, when, and what it found, which is the coverage
 *     record the scheduler reads to pick the next partition, and the
 *     sweep's note, which briefs the next sweep of the same partition;
 *   - the partition's claims as the agent reads them: assessed claims,
 *     those re-assessed since the last sweep first, then by importance;
 *   - the flag write path: the primary claim's Steward is enqueued with
 *     the tension as context, which opens its assess group on the ledger,
 *     and the flag records the checker's estimate that a fresh pass would
 *     change something (expected_gain). That estimate is the flag's whole
 *     say in funding: it goes to the General mandate's inbox with the
 *     flag (mandate-inbox-service.ts), and its program officers decide
 *     under the operating policy whether the pass is worth commissioning;
 *   - the flag record, so the checker's precision ("did the passes its
 *     flags bought change anything?") is a query, as a Lookout's is.
 *
 * What the checker can cause is deliberately a candidate, never a
 * conclusion: it writes no assessment, no edge, no importance and no
 * valuation, and it moves no money.
 */
import { randomUUID } from "node:crypto";
import { oneLabelOnly } from "./judgment-version-service.js";
import { layered, lowerRowSql, oneCutForClaimSql } from "./layer-service.js";
import { rawQuery } from "../db/client.js";
import { ensureAssessActions, ASSESS_GROUP } from "./action-service.js";
import { slotColumnSql } from "./steward-lease.js";
import { enqueueSteward } from "./queue-service.js";
import { flagReadSql, flagWaitsSql } from "./inbox-service.js";
import { refreshQueuePriority } from "./priority-service.js";
import { raiseToMandate } from "./mandate-inbox-service.js";
import { getGeneralMandate } from "./allocation-policy-service.js";
import { credenceGap, impliedProbability } from "./quantity-math.js";
import type { QuantityEstimate } from "../schemas/kinds.js";
import { currentLabel } from "../llm/usage-context.js";
import { ownWorkSql } from "./mirrored-node-service.js";
import { importanceSql, notSetAsideSql, overlaid } from "./overlay-service.js";

/**
 * What kind of incoherence a flag names. A label for the record and the
 * precision read, not a rule: the checker's rationale is the substance.
 */
export const CONSISTENCY_FLAG_KINDS = [
  // Something established elsewhere in the graph (a decisive argument, a
  // well-supported finding, a framework shown unsound, a measurement),
  // often in another field, bears directly on an assessment that does not
  // weigh it: the flag is how it reaches the fields it affects (§III.3).
  "unweighed_consideration",
  // Two assessments rest on reasoning that cannot both hold: one treats as
  // established what the other argues is doubtful, or they read the same
  // evidence in incompatible ways.
  "reasoning_conflict",
  // An assessment never weighs evidence or argument recorded under another
  // claim that bears on it directly.
  "overlooked_evidence",
  // A verdict that is not a defensible function of its subclaims and direct
  // evidence, or dependents that presuppose different verdicts on the same
  // upstream claim.
  "dependency_mismatch",
  // An assessment that rests on a neighbor's verdict that has since changed.
  "stale_premise",
  // Figures that do not agree (§III.3): a claim about which side of a figure
  // a quantity lies whose credence the quantity's estimate does not bear
  // out, or a quantity whose estimate disagrees with those it is defined
  // from or rests on one instrument's readings without weighing them.
  "numeric_mismatch",
  // A question whose standing or favored answer does not agree with the
  // assessments of the answers it draws on (§II.5).
  "answer_mismatch",
  "other",
] as const;
export type ConsistencyFlagKind = (typeof CONSISTENCY_FLAG_KINDS)[number];

/** The kinds a flag may raise on the primary alone (#997). */
const SINGLE_NODE_FLAG_KINDS: ReadonlySet<string> = new Set<ConsistencyFlagKind>(["dependency_mismatch"]);

/**
 * The checker is told each of these in its tool descriptions, and a note or
 * rationale over its limit is refused with a request for a shorter one,
 * never cut (CLAUDE.md, "Constraints on agents").
 */
export const CONSISTENCY_BOUNDS = {
  /** A flag's rationale: what the Steward reads in its trigger context. */
  rationaleChars: 2_000,
  /**
   * The sweep note is the checker's memory of a partition, and it opens the
   * next sweep's briefing; past this it would crowd the briefing.
   */
  noteChars: 4_000,
  /** list_partition_claims: a node's text and summary as listed (get_claim reads them whole). */
  listingTextChars: 300,
  listingSummaryChars: 500,
  /** Claims one flag or comparison may name. */
  maxClaims: 8,
  /**
   * A running sweep older than this is treated as abandoned. A sweep takes
   * minutes; the ledger reopens a still-running action after an hour.
   */
  reclaimHours: 1,
  /**
   * A partition swept more recently than this is not due, however much in
   * it changed: the passes a sweep's own flags buy land one by one, and the
   * next sweep should read their outcome together, not chase each.
   */
  resweepHours: 24,
} as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function clampReal(v: unknown, min: number, max: number, dflt: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

/** The claim ids a model named, de-duplicated, uuids only, primary first. */
function normalizeClaimIds(primary: string, raw: unknown): string[] {
  const out = [primary];
  if (Array.isArray(raw)) {
    for (const v of raw) {
      const id = String(v).trim();
      if (isUuid(id) && !out.includes(id)) out.push(id);
    }
  }
  return out.slice(0, CONSISTENCY_BOUNDS.maxClaims);
}

/**
 * A node's current record of its own kind (constitution §II.1, §II.5): a
 * claim's verdict (assessments), a quantity's estimate (quantity_estimates),
 * a question's standing (question_assessments). `assessments` holds verdicts
 * on propositions only, so a sweep that read it alone would never see a
 * quantity or a question, and the §III.3 figure and answer checks would have
 * no node to flag (#735). Joined on a claims row aliased `c`; the record's
 * id is what a flag snapshots (assessment_id_at_flag carries no foreign
 * key, so it holds any of the three).
 */
/**
 * SQL condition: a sweep's row is at the label of the work in progress.
 * Empty where `public` is the only label, and the statement is what it was.
 */
const OWN_LABEL_ONLY = () => (oneLabelOnly() ? "" : ` AND sensitivity_label = minerval_write_label()`);

const CURRENT_RECORD_JOINS = `
  LEFT JOIN assessments_in_force a ON a.claim_id = c.id AND c.kind = 'claim'
  LEFT JOIN quantity_estimates_in_force qe ON qe.claim_id = c.id AND c.kind = 'quantity'
  LEFT JOIN question_assessments_in_force qa ON qa.claim_id = c.id AND c.kind = 'question'`;
const RECORD_ID = `COALESCE(a.id, qe.id, qa.id)`;
/** A question's standing reads as its status; a quantity has none (its estimate is the record). */
const RECORD_STATUS = `COALESCE(a.status, qa.standing)`;
const RECORD_AT = `COALESCE(a.assessed_at, qe.assessed_at, qa.assessed_at)`;
const FAVORED = `(CASE WHEN qa.id IS NOT NULL THEN qa.favored_claim_ids::text[] END)`;

// ---------------------------------------------------------------------------
// Partitions and sweeps
// ---------------------------------------------------------------------------

export type SweepPartition =
  | { partition: "tag"; tagId: string; label: string }
  | { partition: "residual"; tagId: null; label: string }
  | { partition: "graph"; tagId: null; label: string };

export interface PartitionStatus {
  partition: "tag" | "residual";
  tag_id: string | null;
  label: string;
  /** Live claims in the partition. */
  claims: number;
  /**
   * Of those, the assessed nodes a sweep reads (a claim with a verdict, a
   * quantity with an estimate, a question with a standing): what a sweep
   * of the partition is priced by (#756).
   */
  assessed: number;
  /** Sum of those claims' importance: where a sweep's budget lands first. */
  importance_mass: number;
  last_swept_at: Date | null;
  /** Verdicts, estimates and standings written in the partition since its last sweep. */
  changed_since: number;
  /**
   * Of those, the ones recorded at the label of the work in progress. Where
   * a deployment has more than one label a partition is swept at each
   * label that has judgments of its own in it (reconcileConsistencySweeps
   * in action-service.ts); with one label this is changed_since.
   */
  changed_at_own_label: number;
  /**
   * Of the live claims, those that are this deployment's to judge at the
   * label of the work in progress: all of them, except where a mirror of
   * the public graph is held, where a mirrored node at its own label is the
   * public graph's (mirrored-node-service.ts, ownWorkSql).
   */
  own_claims: number;
}

/**
 * Every sweep partition with its coverage record: each tag carrying at
 * least `minTagClaims` live claims, then one residual bucket for the live
 * claims no such tag covers. A two-claim tag cannot hold a cross-claim
 * tension worth a sweep of its own, so the long tail of small tags is
 * swept through the bucket instead.
 *
 * It lists what the work in progress reads: the nodes, tags and judgments
 * of its label and the labels that reads. A partition's last sweep is the
 * last one at the work's own label, since a sweep at another label did not
 * read this label's judgments. With one label that is every sweep.
 */
export async function listPartitions(minTagClaims: number): Promise<PartitionStatus[]> {
  const rows = await rawQuery<{
    partition: "tag" | "residual";
    tag_id: string | null;
    label: string;
    claims: number;
    assessed: number;
    importance_mass: number;
    last_swept_at: Date | null;
    changed_since: number;
    changed_at_own_label: number;
    own_claims: number;
  }>(
    `WITH live AS (
       SELECT id, ${importanceSql("claims")} AS importance, (TRUE${ownWorkSql("claims")}) AS own
         FROM claims WHERE state = 'active' AND merged_into IS NULL
     ),
     tagged AS (
       SELECT tg.tag_id, l.id AS claim_id, l.importance, l.own
         FROM taggings tg
         JOIN live l ON l.id = tg.subject_id
         JOIN tags t ON t.id = tg.tag_id AND t.status = 'active'
        WHERE tg.subject_kind = 'claim'
     ),
     sweepable AS (
       SELECT tag_id FROM tagged GROUP BY tag_id HAVING COUNT(*) >= $1
     ),
     members AS (
       SELECT tag_id, claim_id, importance, own FROM tagged
        WHERE tag_id IN (SELECT tag_id FROM sweepable)
       UNION ALL
       SELECT NULL::uuid, l.id, l.importance, l.own FROM live l
        WHERE NOT EXISTS (SELECT 1 FROM tagged t
                           WHERE t.claim_id = l.id
                             AND t.tag_id IN (SELECT tag_id FROM sweepable))
     ),
     last_sweep AS (
       SELECT tag_id, partition, MAX(started_at) AS at
         FROM consistency_sweeps WHERE status = 'done'${OWN_LABEL_ONLY()}
        GROUP BY tag_id, partition
     ),
     keyed AS (
       SELECT m.tag_id, m.claim_id, m.importance, m.own, ls.at
         FROM members m
         LEFT JOIN last_sweep ls
                ON ls.tag_id IS NOT DISTINCT FROM m.tag_id
               AND ls.partition = CASE WHEN m.tag_id IS NULL THEN 'residual' ELSE 'tag' END
     ),
     records AS (
       SELECT claim_id, assessed_at, sensitivity_label FROM assessments
       UNION ALL SELECT claim_id, assessed_at, sensitivity_label FROM quantity_estimates
       UNION ALL SELECT claim_id, assessed_at, sensitivity_label FROM question_assessments
     ),
     changed AS (
       SELECT k.tag_id, COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE r.sensitivity_label = minerval_write_label())::int AS own
         FROM keyed k
         JOIN records r ON r.claim_id = k.claim_id
                       AND (k.at IS NULL OR r.assessed_at > k.at)
        GROUP BY k.tag_id
     )
     SELECT CASE WHEN k.tag_id IS NULL THEN 'residual' ELSE 'tag' END AS partition,
            k.tag_id,
            COALESCE(t.slug, 'residual') AS label,
            COUNT(*)::int AS claims,
            COUNT(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM claims c ${CURRENT_RECORD_JOINS}
               WHERE c.id = k.claim_id AND ${RECORD_ID} IS NOT NULL))::int AS assessed,
            -- Summed as numeric, which is exact: a sum of reals depends on the
            -- order the rows arrive in, so the same partition could read back
            -- a different last digit from one call to the next.
            COALESCE(SUM(k.importance::numeric), 0)::real AS importance_mass,
            k.at AS last_swept_at,
            COALESCE(MAX(ch.n), 0)::int AS changed_since,
            COALESCE(MAX(ch.own), 0)::int AS changed_at_own_label,
            COUNT(*) FILTER (WHERE k.own)::int AS own_claims
       FROM keyed k
       LEFT JOIN tags t ON t.id = k.tag_id
       LEFT JOIN changed ch ON ch.tag_id IS NOT DISTINCT FROM k.tag_id
      GROUP BY k.tag_id, t.slug, k.at`,
    [minTagClaims]
  );
  return rows.map((r) => ({
    ...r,
    claims: Number(r.claims),
    assessed: Number(r.assessed),
    importance_mass: Number(r.importance_mass),
    changed_since: Number(r.changed_since),
    changed_at_own_label: Number(r.changed_at_own_label),
    own_claims: Number(r.own_claims),
  }));
}

/**
 * The partitions due a sweep, most due first: never-swept partitions,
 * then the most assessments written since the last sweep, then the most
 * importance. A partition where nothing was re-assessed since its last
 * sweep is not due (the sweep would read what it already read), nor is one
 * swept within CONSISTENCY_BOUNDS.resweepHours, nor one with a sweep still
 * running (younger than the reclaim window) or failed within the re-sweep
 * interval. Nor is one with no node of this deployment's own: where a
 * mirror of the public graph is held, a partition of mirrored nodes alone
 * is the public graph's to sweep, as their assessments are its to make.
 */
export async function duePartitions(minTagClaims: number): Promise<DuePartition[]> {
  const [partitions, running] = await Promise.all([
    listPartitions(minTagClaims),
    // Busy: a sweep still running, or one that failed within the re-sweep
    // interval (a partition whose sweeps keep failing must not take the
    // day's cap by looking never-swept).
    rawQuery<{ tag_id: string | null; partition: string }>(
      `SELECT tag_id, partition FROM consistency_sweeps
        WHERE ((status = 'running' AND started_at > now() - make_interval(hours => $1))
           OR (status = 'error' AND started_at > now() - make_interval(hours => $2)))${OWN_LABEL_ONLY()}`,
      [CONSISTENCY_BOUNDS.reclaimHours, CONSISTENCY_BOUNDS.resweepHours]
    ),
  ]);
  const busy = (p: PartitionStatus) =>
    running.some((r) => r.partition === p.partition && r.tag_id === p.tag_id);
  const due = partitions
    .filter((p) => p.claims > 0 && p.own_claims > 0 && !busy(p))
    .filter(
      (p) =>
        p.last_swept_at === null ||
        (p.changed_since > 0 &&
          Date.now() - new Date(p.last_swept_at).getTime() >= CONSISTENCY_BOUNDS.resweepHours * 3_600_000)
    )
    .sort((a, b) => {
      const neverA = a.last_swept_at === null ? 1 : 0;
      const neverB = b.last_swept_at === null ? 1 : 0;
      if (neverA !== neverB) return neverB - neverA;
      if (a.changed_since !== b.changed_since) return b.changed_since - a.changed_since;
      return b.importance_mass - a.importance_mass;
    });
  return due.map((p) => ({ ...toSweepPartition(p), assessed: p.assessed, changedAtOwnLabel: p.changed_at_own_label }));
}

/** A partition due a sweep, with the size its sweep is priced by (#756) and how much of what changed is this label's own. */
export type DuePartition = SweepPartition & { assessed: number; changedAtOwnLabel: number };

function toSweepPartition(p: PartitionStatus): SweepPartition {
  return p.partition === "tag"
    ? { partition: "tag", tagId: p.tag_id!, label: p.label }
    : { partition: "residual", tagId: null, label: p.label };
}

/** The partition due next, or null when none is. */
export async function nextSweepPartition(minTagClaims: number): Promise<SweepPartition | null> {
  return (await duePartitions(minTagClaims))[0] ?? null;
}

/** A sweep row's target_ref: the tag id, or "residual". */
export function partitionRef(p: SweepPartition): string {
  return p.partition === "tag" ? p.tagId : p.partition;
}

/** The partition a sweep row's target_ref names, or null if it no longer exists. */
export async function partitionFromRef(ref: string): Promise<SweepPartition | null> {
  if (ref === "residual") return { partition: "residual", tagId: null, label: "residual" };
  if (ref === "graph") return { partition: "graph", tagId: null, label: "whole graph" };
  if (!isUuid(ref)) return null;
  const [tag] = await rawQuery<{ id: string; slug: string }>(
    `SELECT id, slug FROM tags WHERE id = $1 AND status = 'active'`,
    [ref]
  );
  return tag ? { partition: "tag", tagId: tag.id, label: tag.slug } : null;
}

/** The live claims no sweepable tag covers: the residual bucket's scope. */
export async function residualClaimIds(minTagClaims: number): Promise<string[]> {
  const rows = await rawQuery<{ id: string }>(
    `WITH sweepable AS (
       SELECT tg.tag_id
         FROM taggings tg
         JOIN claims c ON c.id = tg.subject_id
         JOIN tags t ON t.id = tg.tag_id AND t.status = 'active'
        WHERE tg.subject_kind = 'claim' AND c.state = 'active' AND c.merged_into IS NULL
        GROUP BY tg.tag_id HAVING COUNT(*) >= $1
     )
     SELECT c.id FROM claims c
      WHERE c.state = 'active' AND c.merged_into IS NULL
        AND NOT EXISTS (SELECT 1 FROM taggings tg
                         WHERE tg.subject_kind = 'claim' AND tg.subject_id = c.id
                           AND tg.tag_id IN (SELECT tag_id FROM sweepable))`,
    [minTagClaims]
  );
  return rows.map((r) => r.id);
}

/**
 * The claims a partition covers: a tag's live claims, the residual
 * bucket's, or null for the whole graph.
 */
export interface PartitionScope {
  tagId?: string | null;
  claimIds?: string[] | null;
}

export async function scopeForPartition(
  p: SweepPartition,
  minTagClaims: number
): Promise<PartitionScope> {
  if (p.partition === "tag") return { tagId: p.tagId };
  if (p.partition === "residual") return { claimIds: await residualClaimIds(minTagClaims) };
  return {};
}

export async function startSweep(
  p: SweepPartition,
  variant: "standard" | "strong" | null = null
): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO consistency_sweeps (tag_id, partition, variant, sensitivity_label) VALUES ($1, $2, $3, $4) RETURNING id`,
    [p.tagId, p.partition, variant, currentLabel()]
  );
  return row!.id;
}

export async function finishSweep(input: {
  sweepId: string;
  status: "done" | "error";
  runId?: string | null;
  claimsInScope: number;
  flagsRaised: number;
  note?: string | null;
  error?: string | null;
  /** What the run was metered at, when it ran under a pass meter (#756). */
  costMicroUsd?: number | null;
}): Promise<void> {
  await rawQuery(
    `UPDATE consistency_sweeps
        SET status = $2, run_id = COALESCE($3, run_id), claims_in_scope = $4,
            flags_raised = $5, note = $6, error = $7, finished_at = now(),
            cost_micro_usd = COALESCE($8, cost_micro_usd)
      WHERE id = $1`,
    [
      input.sweepId,
      input.status,
      input.runId ?? null,
      input.claimsInScope,
      input.flagsRaised,
      input.note ? input.note.slice(0, CONSISTENCY_BOUNDS.noteChars) : null,
      input.error ? input.error.slice(0, 2_000) : null,
      input.costMicroUsd == null ? null : Math.round(input.costMicroUsd),
    ]
  );
}

/** Close sweeps left running past the reclaim window (a crashed process). */
export async function reclaimAbandonedSweeps(): Promise<number> {
  const rows = await rawQuery<{ id: string }>(
    `UPDATE consistency_sweeps
        SET status = 'error', error = 'abandoned', finished_at = now()
      WHERE status = 'running'
        AND started_at < now() - make_interval(hours => $1)
     RETURNING id`,
    [CONSISTENCY_BOUNDS.reclaimHours]
  );
  return rows.length;
}

// ---------------------------------------------------------------------------
// What a sweep reads
// ---------------------------------------------------------------------------

export interface PartitionClaim {
  claim_id: string;
  /** claim, quantity or question. */
  kind: string;
  text: string;
  importance: number;
  /** A claim's verdict, or a question's standing; null on a quantity. */
  status: string | null;
  credence: number | null;
  confidence: number | null;
  /** A quantity's current estimate (quantityEstimateSchema); null otherwise. */
  estimate: unknown;
  /** A question's favored answers; null otherwise. */
  favored_answer_ids: string[] | null;
  assessed_at: string;
  /** Re-assessed since this partition's last sweep (or never swept). */
  changed: boolean;
  summary: string | null;
  /** Edges out of (subclaims) and into (dependents) this claim. */
  subclaims: number;
  dependents: number;
  /**
   * Of its subclaims, how many are recorded AGAINST it (contradicts) and
   * how many it needs (requires): the considerations its reasoning has to
   * engage, so where an overlooked one would be.
   */
  against: number;
  required: number;
  /** A consistency flag on this claim is still waiting for its pass. */
  flag_open: boolean;
  /**
   * Its Steward is already queued or running (for any reason): its verdict
   * is about to be looked at again, so flagging it adds nothing, but it
   * stays in the listing as context for reading its neighbors.
   */
  steward_pending: boolean;
}

/**
 * The partition's assessed nodes as a sweep reads them: claims with a
 * verdict, quantities with an estimate, questions with a standing. Those
 * re-assessed since `since` first (where new incoherence comes from), then
 * by importance. A node whose Steward is already queued is listed, and
 * marked: it is still the context its neighbors are read against.
 */
export async function partitionClaims(
  scope: PartitionScope,
  opts: { since?: Date | null; limit?: number; offset?: number } = {}
): Promise<{ total: number; claims: PartitionClaim[] }> {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 20));
  const offset = Math.max(0, opts.offset ?? 0);
  const rows = await rawQuery<PartitionClaim & { total: number; assessed_at: Date }>(
    `WITH scoped AS (
       SELECT subject_id AS claim_id FROM taggings
        WHERE $1::uuid IS NOT NULL AND tag_id = $1::uuid AND subject_kind = 'claim'
       UNION
       SELECT unnest($2::uuid[])
     )
     SELECT c.id AS claim_id, c.kind, c.text, ${importanceSql("c")} AS importance, ${RECORD_STATUS} AS status,
            a.claim_credence AS credence, a.confidence, qe.estimate,
            ${FAVORED} AS favored_answer_ids,
            ${RECORD_AT} AS assessed_at, COALESCE(a.summary, qe.summary, qa.summary) AS summary,
            ($3::timestamptz IS NULL OR ${RECORD_AT} > $3) AS changed,
            (SELECT COUNT(*)::int FROM claim_relationships r WHERE r.parent_claim_id = c.id) AS subclaims,
            (SELECT COUNT(*)::int FROM claim_relationships r WHERE r.child_claim_id = c.id) AS dependents,
            (SELECT COUNT(*)::int FROM claim_relationships r
              WHERE r.parent_claim_id = c.id AND r.relation_type = 'contradicts') AS against,
            (SELECT COUNT(*)::int FROM claim_relationships r
              WHERE r.parent_claim_id = c.id AND r.relation_type = 'requires') AS required,
            EXISTS (SELECT 1 FROM consistency_flags f
                     WHERE f.primary_claim_id = c.id AND ${flagWaitsSql("f")}) AS flag_open,
            (${slotColumnSql("steward_state", "c")} IN ('pending', 'running')) AS steward_pending,
            COUNT(*) OVER ()::int AS total
       FROM claims c ${CURRENT_RECORD_JOINS}
      WHERE c.state = 'active' AND c.merged_into IS NULL
        AND ${RECORD_ID} IS NOT NULL
        AND (($1::uuid IS NULL AND $2::uuid[] IS NULL) OR c.id IN (SELECT claim_id FROM scoped))
      ORDER BY changed DESC, ${importanceSql("c")} DESC, c.id
      LIMIT $4 OFFSET $5`,
    [scope.tagId ?? null, scope.claimIds ?? null, opts.since ?? null, limit, offset]
  );
  return {
    total: Number(rows[0]?.total ?? 0),
    claims: rows.map(({ total: _total, ...r }) => ({
      ...r,
      importance: Number(r.importance),
      assessed_at: new Date(r.assessed_at).toISOString(),
    })),
  };
}

/** When this partition was last swept to completion, and that sweep's note. */
export async function lastSweepOf(
  p: SweepPartition
): Promise<{ started_at: Date; note: string | null } | null> {
  const [row] = await rawQuery<{ started_at: Date; note: string | null }>(
    `SELECT started_at, note FROM consistency_sweeps
      WHERE status = 'done' AND partition = $1 AND tag_id IS NOT DISTINCT FROM $2::uuid
      ORDER BY started_at DESC LIMIT 1`,
    [p.partition, p.tagId]
  );
  return row ?? null;
}

export interface ComparedClaim {
  claim_id: string;
  kind: string;
  text: string;
  importance: number;
  /** A claim's verdict, or a question's standing; null on a quantity. */
  status: string | null;
  credence: number | null;
  confidence: number | null;
  /** A quantity's current estimate; null otherwise. */
  estimate: unknown;
  /** A question's favored answers; null otherwise. */
  favored_answer_ids: string[] | null;
  assessed_at: string | null;
  model: string | null;
  summary: string | null;
  /**
   * On a graph with more than one label: the node's current judgments at
   * the other labels the sweep reads, where it has any. The fields above
   * are the judgment in force for the sweep.
   */
  also_judged_at?: JudgedBeside[];
  /**
   * The head of the reasoning trace (a quantity's work): where the verdict
   * is argued, at most TRACE_EXCERPT_CHARS.
   */
  trace_excerpt: string | null;
  /** The whole trace's length, so a cut excerpt says how much was not shown. */
  trace_chars: number;
  trace_truncated: boolean;
}

/** A current judgment of a node at a label the reader reads, other than the one in force for it. */
export interface JudgedBeside {
  label: string;
  status: string | null;
  credence: number | null;
  confidence: number | null;
  estimate: unknown | null;
  summary: string | null;
  assessed_at: string | null;
}

/**
 * For each of `ids` that carries a current judgment the reader may read
 * besides the one in force for it: those judgments, by label. Empty on a
 * graph with one label, where a node has one.
 */
async function judgedBeside(ids: string[]): Promise<Map<string, JudgedBeside[]>> {
  const out = new Map<string, JudgedBeside[]>();
  if (!overlaid() || ids.length === 0) return out;
  const rows = await rawQuery<JudgedBeside & { claim_id: string; at: Date | null }>(
    `SELECT claim_id, sensitivity_label AS label, status, claim_credence AS credence, confidence, NULL::jsonb AS estimate, summary, assessed_at AS at
       FROM assessments_versions WHERE claim_id = ANY($1::uuid[]) AND NOT in_force
     UNION ALL
     SELECT claim_id, sensitivity_label, NULL, NULL, NULL, estimate, summary, assessed_at
       FROM quantity_estimates_versions WHERE claim_id = ANY($1::uuid[]) AND NOT in_force
     UNION ALL
     SELECT claim_id, sensitivity_label, standing, NULL, confidence, NULL, summary, assessed_at
       FROM question_assessments_versions WHERE claim_id = ANY($1::uuid[]) AND NOT in_force
     ORDER BY 1, 2`,
    [ids]
  );
  for (const { claim_id, at, ...r } of rows) {
    out.set(claim_id, [...(out.get(claim_id) ?? []), { ...r, assessed_at: at ? new Date(at).toISOString() : null }]);
  }
  return out;
}

export interface ComparedRelation {
  kind: "edge" | "link";
  /** Edge: parent → child. Link: a ↔ b. */
  from: string;
  to: string;
  relation: string;
  reasoning: string;
}

// Long enough to see whether a trace engages a given consideration, which
// is the read an overlooked-evidence judgment turns on; get_claim reads the
// rest. Stated in compare_assessments' description.
export const TRACE_EXCERPT_CHARS = 5_000;

/**
 * Up to CONSISTENCY_BOUNDS.maxClaims claims side by side with their current
 * assessments and every edge or link among them: the one read a coherence
 * judgment needs, so the agent does not rebuild it from a handful of
 * get_claim calls.
 */
export async function compareAssessments(
  rawIds: unknown
): Promise<{ claims: ComparedClaim[]; relations: ComparedRelation[]; unknown: string[] }> {
  const ids = (Array.isArray(rawIds) ? rawIds : [])
    .map((v) => String(v).trim())
    .filter(isUuid)
    .filter((v, i, a) => a.indexOf(v) === i)
    .slice(0, CONSISTENCY_BOUNDS.maxClaims);
  if (ids.length === 0) return { claims: [], relations: [], unknown: [] };
  const rows = await rawQuery<{
    id: string;
    kind: string;
    text: string;
    importance: number;
    status: string | null;
    claim_credence: number | null;
    confidence: number | null;
    estimate: unknown;
    favored_answer_ids: string[] | null;
    assessed_at: Date | null;
    model: string | null;
    summary: string | null;
    reasoning_trace: string | null;
  }>(
    `SELECT c.id, c.kind, c.text, ${importanceSql("c")} AS importance, ${RECORD_STATUS} AS status, a.claim_credence,
            a.confidence, qe.estimate, ${FAVORED} AS favored_answer_ids,
            ${RECORD_AT} AS assessed_at, COALESCE(a.model, qe.model, qa.model) AS model,
            COALESCE(a.summary, qe.summary, qa.summary) AS summary,
            COALESCE(a.reasoning_trace, qe.work, qa.reasoning_trace) AS reasoning_trace
       FROM claims c ${CURRENT_RECORD_JOINS}
      WHERE c.id = ANY($1::uuid[])`,
    [ids]
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const claims: ComparedClaim[] = [];
  const unknown: string[] = [];
  for (const id of ids) {
    const r = byId.get(id);
    if (!r) {
      unknown.push(id);
      continue;
    }
    const traceChars = r.reasoning_trace?.length ?? 0;
    claims.push({
      claim_id: r.id,
      kind: r.kind,
      text: r.text,
      importance: Number(r.importance),
      status: r.status,
      credence: r.claim_credence,
      confidence: r.confidence,
      estimate: r.estimate ?? null,
      favored_answer_ids: r.favored_answer_ids ?? null,
      assessed_at: r.assessed_at ? new Date(r.assessed_at).toISOString() : null,
      model: r.model,
      summary: r.summary,
      trace_excerpt: r.reasoning_trace ? r.reasoning_trace.slice(0, TRACE_EXCERPT_CHARS) : null,
      trace_chars: traceChars,
      trace_truncated: traceChars > TRACE_EXCERPT_CHARS,
    });
  }
  const known = claims.map((c) => c.claim_id);
  // Where a node carries a judgment at more than one label the sweep reads,
  // the one given above is the one in force for it, and the others are
  // given beside it: a judgment made on more owes the one made on less
  // coherence (§VIII.4), so a sweep at a label reads the two against each other.
  const beside = await judgedBeside(known).catch(() => new Map<string, JudgedBeside[]>());
  for (const c of claims) {
    const others = beside.get(c.claim_id);
    if (others) c.also_judged_at = others;
  }
  const [edges, links] = await Promise.all([
    rawQuery<{ parent_claim_id: string; child_claim_id: string; relation_type: string; reasoning: string }>(
      // The edges as the sweep's label has them: one held at two layers
      // once, and none that the label (or a label it reads) has set aside,
      // since the judgment at the label does not rest on such an edge and
      // owes it no commitment (overlay-service.ts).
      `SELECT parent_claim_id, child_claim_id, relation_type, reasoning
         FROM claim_relationships r
        WHERE parent_claim_id = ANY($1::uuid[]) AND child_claim_id = ANY($1::uuid[])${
          layered() ? ` AND ${lowerRowSql("claim_relationships", "r", ["parent_claim_id", "child_claim_id", "relation_type"])} IS NULL` : ""
        }${notSetAsideSql("claim_relationships", "r.id")}`,
      [known]
    ),
    rawQuery<{ claim_a_id: string; claim_b_id: string; kind: string; reasoning: string }>(
      `SELECT claim_a_id, claim_b_id, kind, reasoning
         FROM claim_links
        WHERE claim_a_id = ANY($1::uuid[]) AND claim_b_id = ANY($1::uuid[])`,
      [known]
    ),
  ]);
  const relations: ComparedRelation[] = [
    ...edges.map((e) => ({
      kind: "edge" as const,
      from: e.parent_claim_id,
      to: e.child_claim_id,
      relation: e.relation_type,
      reasoning: e.reasoning,
    })),
    ...links.map((l) => ({
      kind: "link" as const,
      from: l.claim_a_id,
      to: l.claim_b_id,
      relation: l.kind,
      reasoning: l.reasoning,
    })),
  ];
  return { claims, relations, unknown };
}

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

export type ConsistencyFlagResult =
  | {
      ok: true;
      flag_id: string;
      duplicate: false;
      action_id: string | null;
      expected_gain: number;
      note: string;
    }
  | { ok: true; flag_id: string; duplicate: true; note: string }
  | { ok: false; code: string; problem: string };

/** What a flag's context says about a node's current judgment, by kind. */
interface NodeJudgment {
  kind?: string | null;
  status: string | null;
  claim_credence: number | null;
  /** The node's own summary: what it establishes, for the Steward reading the flag. */
  summary?: string | null;
  /** The node has a current record of its kind (a quantity's estimate shows no status). */
  has_record?: boolean;
}

function describeAssessment(a: NodeJudgment | undefined): string {
  if (!a) return "unassessed";
  if (a.kind === "quantity") return a.has_record ? "a quantity, estimated" : "a quantity, not yet estimated";
  if (a.kind === "question") return a.status ? `a question, ${a.status}` : "a question, not yet judged";
  if (!a.status) return "unassessed";
  return a.claim_credence !== null && a.claim_credence !== undefined
    ? `${a.status}, credence ${Number(a.claim_credence).toFixed(2)}`
    : a.status;
}

/** "this claim's assessment", "this quantity's estimate", "this question's standing". */
function judgmentNoun(kind: string | null | undefined): string {
  if (kind === "quantity") return "this quantity's estimate";
  if (kind === "question") return "this question's standing";
  return "this claim's assessment";
}

/** How much of each cited node's summary a flag's context carries. */
const FLAG_CONTEXT_SUMMARY_CHARS = 600;

/**
 * The Steward's trigger context for a flag: the tension in the checker's
 * words, the neighbors with their current verdicts, and the three ways a
 * reconciliation can go.
 */
export function consistencyFlagContext(input: {
  kind: string;
  rationale: string;
  primary: { id: string } & NodeJudgment;
  others: Array<{ id: string; text: string } & NodeJudgment>;
}): string {
  // Each cited node with what it holds and the start of its own summary,
  // so a consideration from elsewhere (another field, a node outside this
  // one's decomposition) arrives with enough to act on; get_claim reads it
  // whole.
  const neighbors = input.others
    .map((o) => {
      const summary = o.summary?.trim()
        ? `\n  Its summary: ${o.summary.trim().slice(0, FLAG_CONTEXT_SUMMARY_CHARS)}` +
          `${o.summary.trim().length > FLAG_CONTEXT_SUMMARY_CHARS ? "... (get_claim reads the rest)" : ""}`
        : "";
      return `- ${o.id} "${o.text.slice(0, 160)}" (${describeAssessment(o)})${summary}`;
    })
    .join("\n");
  const fromElsewhere =
    input.kind === "unweighed_consideration"
      ? `The checker reads these as establishing something your assessment does ` +
        `not weigh. They may sit outside this node's decomposition or field; ` +
        `whether they bear here is decided at this node, on the evidence and ` +
        `argument here.\n`
      : "";
  if (input.others.length === 0) {
    return (
      `A consistency sweep finds that ${judgmentNoun(input.primary.kind)} (${describeAssessment(input.primary)}) ` +
      `does not follow from its own reasoning and evidence (${input.kind}).\n` +
      `The checker's reading: ${input.rationale}\n` +
      `Reconcile it. The defect may be in this verdict (revise it), in the ` +
      `reasoning (say what it missed), or in the node's structure (fix its ` +
      `decomposition, or escalate to the Curator). Or the reasoning may ` +
      `already support the verdict, and should say how. The checker's reading ` +
      `is a flag, not a verdict: weigh it, verify what it turns on, and decide.`
    );
  }
  return (
    `A consistency sweep finds that ${judgmentNoun(input.primary.kind)} (${describeAssessment(input.primary)}) ` +
    `does not cohere with what the graph records about these claims (${input.kind}):\n${neighbors}\n` +
    fromElsewhere +
    `The checker's reading: ${input.rationale}\n` +
    `Reconcile it. The defect may be in this verdict (revise it), in a ` +
    `neighbor's (say so in your reasoning), or in the edge itself (fix it if ` +
    `it is in your decomposition, else escalate to the Curator). Or the ` +
    `tension may be apparent and your reasoning should say why both verdicts ` +
    `stand. The checker's reading is a flag, not a verdict: weigh it, verify ` +
    `what it turns on, and decide.`
  );
}

/**
 * Raise a flag: the primary claim becomes a candidate (enqueued to the
 * Steward lane with trigger consistency_flag and the tension as context,
 * which opens its assess group), and the flag's expected_gain enters the
 * formula mandates' valuation of that group while it stays open. Nothing
 * here writes a valuation: the formula prices the pass like any other,
 * and the allocator decides whether it runs.
 *
 * Folding: a flag on a primary whose earlier flag no pass has read yet
 * is a repeat, not a new flag: its reading still reaches the waiting pass,
 * and the earlier flag takes the larger gain and the union of claims.
 */
/**
 * Price the flagged pass now rather than at the allocation scheduler's next
 * tick: the Steward lane's allocator runs on demand, and a flag raised
 * mid-drain would otherwise wait while the day's room went to work valued
 * before it existed. Also restamps the display priority, which
 * enqueueSteward computed before the flag row was written.
 */
async function revalue(claimId: string, input?: { rationale?: string; expectedGain?: number }): Promise<void> {
  await refreshQueuePriority(claimId);
  // The General mandate's officers decide whether the pass is worth paying
  // for now; the flag's expected gain is the Checker's estimate, for them.
  const general = await getGeneralMandate();
  const [row] = await rawQuery<{ id: string }>(
    `SELECT id FROM actions WHERE exclusion_group = $1 AND variant = 'standard' AND status = 'open' LIMIT 1`,
    [ASSESS_GROUP(claimId)]
  );
  if (general && row) {
    await raiseToMandate({
      grantId: general.grantId,
      targetNodeId: claimId,
      source: "the Consistency Checker",
      summary: input?.rationale ?? "A consistency flag asks for a fresh pass.",
      detail: { action_id: row.id, ...(input?.expectedGain != null ? { expected_gain: input.expectedGain } : {}) },
    });
  }
}

type FlagInput = {
  kind: string;
  primaryClaimId: string;
  claimIds: unknown;
  rationale: string;
};

type CheckedFlag = {
  ok: true;
  rationale: string;
  claimIds: string[];
  /** assessment_id: the id of the primary's current verdict, estimate or standing. */
  primary: { id: string; text: string; kind: string; status: string | null; claim_credence: number | null; assessment_id: string };
  others: Array<{ id: string; text: string } & NodeJudgment>;
};

/**
 * Validate a flag the way flag_inconsistency would, without writing: the
 * kind, a real rationale within its stated length, an active primary with a
 * current judgment of its kind (a claim's verdict, a quantity's estimate, a
 * question's standing), and at least one other known node. The dry-run read
 * uses it so that what it counts is what a live sweep could actually have
 * raised.
 */
export async function checkFlagInput(
  input: FlagInput
): Promise<CheckedFlag | { ok: false; code: string; problem: string }> {
  const rationale = String(input.rationale ?? "").trim();
  if (rationale.length < 20) {
    return { ok: false, code: "RATIONALE", problem: "Say what does not cohere and why, in a few sentences" };
  }
  // Refused, not cut: the end of a rationale is often where the claim ids
  // the Steward needs are named.
  if (rationale.length > CONSISTENCY_BOUNDS.rationaleChars) {
    return {
      ok: false,
      code: "RATIONALE_LENGTH",
      problem:
        `The rationale is ${rationale.length} characters; it may be at most ` +
        `${CONSISTENCY_BOUNDS.rationaleChars}. Nothing was flagged: say where the ` +
        `assessments conflict and cite the claim ids more briefly, and call again.`,
    };
  }
  if (!(CONSISTENCY_FLAG_KINDS as readonly string[]).includes(input.kind)) {
    return { ok: false, code: "KIND", problem: `kind must be one of ${CONSISTENCY_FLAG_KINDS.join(", ")}` };
  }
  if (!isUuid(input.primaryClaimId)) {
    return { ok: false, code: "CLAIM", problem: "primary_claim_id must be a claim id you saw in a tool result" };
  }
  const claimIds = normalizeClaimIds(input.primaryClaimId, input.claimIds);
  // A dependency mismatch can sit inside one judgment: a verdict that does
  // not follow from its own direct evidence (§III.3). Requiring a second node
  // there only invites one named for the sake of the rule (#997). Every
  // other kind is a relation between nodes.
  if (claimIds.length < 2 && !SINGLE_NODE_FLAG_KINDS.has(input.kind)) {
    return {
      ok: false,
      code: "CLAIMS",
      problem:
        "Name at least one other claim in the tension (claim_ids). Only a " +
        "dependency_mismatch may name the primary alone, where its verdict " +
        "does not follow from its own reasoning and evidence.",
    };
  }
  const rows = await rawQuery<{
    id: string;
    text: string;
    kind: string;
    state: string;
    status: string | null;
    claim_credence: number | null;
    assessment_id: string | null;
    summary: string | null;
  }>(
    `SELECT c.id, c.text, c.kind, c.state, ${RECORD_STATUS} AS status, a.claim_credence,
            ${RECORD_ID} AS assessment_id, COALESCE(a.summary, qe.summary, qa.summary) AS summary
       FROM claims c ${CURRENT_RECORD_JOINS}
      WHERE c.id = ANY($1::uuid[])`,
    [claimIds]
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const primary = byId.get(input.primaryClaimId);
  if (!primary || primary.state !== "active") {
    return { ok: false, code: "CLAIM", problem: "No active node with that primary_claim_id" };
  }
  if (!primary.assessment_id) {
    const what =
      primary.kind === "quantity" ? "estimate" : primary.kind === "question" ? "standing" : "assessment";
    return {
      ok: false,
      code: "UNASSESSED",
      problem: `The primary ${primary.kind} has no ${what} yet; there is nothing to reconcile`,
    };
  }
  const missing = claimIds.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    return { ok: false, code: "CLAIMS", problem: `Unknown claim id(s): ${missing.join(", ")}` };
  }
  return {
    ok: true,
    rationale,
    claimIds,
    primary: { ...primary, assessment_id: primary.assessment_id },
    others: claimIds.slice(1).map((id) => {
      const r = byId.get(id)!;
      return {
        id,
        text: r.text,
        kind: r.kind,
        status: r.status,
        claim_credence: r.claim_credence,
        has_record: r.assessment_id !== null,
        summary: r.summary,
      };
    }),
  };
}

export async function flagInconsistency(
  input: FlagInput & { sweepId: string | null; expectedGain: number }
): Promise<ConsistencyFlagResult> {
  const checked = await checkFlagInput(input);
  if (!checked.ok) return checked;
  const { rationale, claimIds, primary, others } = checked;
  const expectedGain = clampReal(input.expectedGain, 0, 1, 0.5);
  const context = consistencyFlagContext({
    kind: input.kind,
    rationale,
    primary: {
      id: primary.id,
      kind: primary.kind,
      status: primary.status,
      claim_credence: primary.claim_credence,
      has_record: true,
    },
    others,
  });

  // An open flag is one no pass has read yet (flagWaitsSql).
  const [open] = await rawQuery<{ id: string; created_at: Date }>(
    `SELECT f.id, f.created_at
       FROM consistency_flags f
      WHERE f.primary_claim_id = $1 AND ${flagWaitsSql("f")}
      ORDER BY f.created_at DESC LIMIT 1`,
    [input.primaryClaimId]
  );
  // Named before it is written, so the message that carries it can say which it is.
  const flagId = open?.id ?? randomUUID();
  const sender = { kind: "consistency_checker" as const, ref: flagId };
  if (open) {
    // A repeat: one pass is already asked for. Its Steward still gets this
    // reading (a second tension on the same claim is information, and the
    // queued context appends), the flag's gain rises to the larger
    // estimate, and the claims in tension accumulate.
    await enqueueSteward({ claimId: input.primaryClaimId, trigger: "consistency_flag", context, sender });
    await rawQuery(
      `UPDATE consistency_flags
          SET repeats = repeats + 1,
              expected_gain = GREATEST(expected_gain, $2),
              claim_ids = ARRAY(SELECT DISTINCT unnest(claim_ids || $3::uuid[])),
              updated_at = now()
        WHERE id = $1`,
      [open.id, expectedGain, claimIds]
    );
    await revalue(input.primaryClaimId, { rationale: input.rationale, expectedGain: input.expectedGain });
    return {
      ok: true,
      flag_id: open.id,
      duplicate: true,
      note:
        `This claim was already flagged on ${new Date(open.created_at).toISOString().slice(0, 10)} ` +
        `and its pass is still waiting; your reading was added to that pass, not raised as a new flag.`,
    };
  }

  await enqueueSteward({ claimId: input.primaryClaimId, trigger: "consistency_flag", context, sender });
  await ensureAssessActions(input.primaryClaimId);
  const [standard] = await rawQuery<{ id: string }>(
    `SELECT id FROM actions
      WHERE exclusion_group = $1 AND variant = 'standard' AND status IN ('open', 'running')
      LIMIT 1`,
    [ASSESS_GROUP(input.primaryClaimId)]
  );
  const [flag] = await rawQuery<{ id: string }>(
    `INSERT INTO consistency_flags
       (sweep_id, kind, primary_claim_id, claim_ids, action_id, rationale,
        expected_gain, status_at_flag, credence_at_flag, assessment_id_at_flag, sensitivity_label, id)
     VALUES ($1, $2, $3, $4::uuid[], $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      input.sweepId,
      input.kind,
      input.primaryClaimId,
      claimIds,
      standard?.id ?? null,
      rationale,
      expectedGain,
      primary.status,
      primary.claim_credence,
      primary.assessment_id,
      currentLabel(),
      flagId,
    ]
  );
  await revalue(input.primaryClaimId, { rationale: input.rationale, expectedGain: input.expectedGain });
  return {
    ok: true,
    flag_id: flag!.id,
    duplicate: false,
    action_id: standard?.id ?? null,
    expected_gain: expectedGain,
    note:
      "Recorded, and the claim's Steward is queued with your reading. Its " +
      "reassessment is valued by the platform's formula with your expected " +
      "gain; the allocator decides whether it runs.",
  };
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

export interface ConsistencyFlagRow {
  id: string;
  sweep_id: string | null;
  kind: string;
  primary_claim_id: string;
  claim_text: string | null;
  claim_ids: string[];
  action_id: string | null;
  action_status: string | null;
  rationale: string;
  expected_gain: number;
  status_at_flag: string | null;
  credence_at_flag: number | null;
  status_now: string | null;
  credence_now: number | null;
  /** A pass has read the flag, or a new verdict, estimate or standing landed on the primary after it. */
  ran: boolean;
  /**
   * ...and it changed status (a question's standing), credence by more than
   * 0.1, or a quantity's estimate. A pass that ran without moving may still
   * have repaired the reasoning (weighed what was overlooked and kept the
   * verdict), which §III.3 also wants; this record cannot tell, so `ran` is
   * the read of whether a flag was acted on, and `moved` only of how often
   * acting changed the outcome.
   */
  moved: boolean;
  repeats: number;
  created_at: Date;
}

// The primary's current record is whichever of its kind's tables holds one
// (#735): a verdict, an estimate, or a standing.
const FLAG_SELECT = `
  SELECT f.id, f.sweep_id, f.kind, f.primary_claim_id, c.text AS claim_text, f.claim_ids,
         f.action_id, x.status AS action_status, f.rationale, f.expected_gain,
         f.status_at_flag, f.credence_at_flag,
         ${RECORD_STATUS} AS status_now, a.claim_credence AS credence_now,
         ((${RECORD_ID} IS NOT NULL AND ${RECORD_ID} IS DISTINCT FROM f.assessment_id_at_flag)
          OR ${flagReadSql("f")}) AS ran,
         (${RECORD_ID} IS NOT NULL AND ${RECORD_ID} IS DISTINCT FROM f.assessment_id_at_flag
          AND (${RECORD_STATUS} IS DISTINCT FROM f.status_at_flag
               OR ABS(COALESCE(a.claim_credence, 0) - COALESCE(f.credence_at_flag, 0)) > 0.1
               OR (qe.id IS NOT NULL AND qe.estimate IS DISTINCT FROM qold.estimate))) AS moved,
         f.repeats, f.created_at
    FROM consistency_flags f
    LEFT JOIN claims c ON c.id = f.primary_claim_id
    LEFT JOIN actions x ON x.id = f.action_id ${CURRENT_RECORD_JOINS}
    LEFT JOIN quantity_estimates qold ON qold.id = f.assessment_id_at_flag`;

export async function listConsistencyFlags(
  opts: { limit?: number; since?: Date | null; sweepId?: string | null } = {}
): Promise<ConsistencyFlagRow[]> {
  return rawQuery<ConsistencyFlagRow>(
    `${FLAG_SELECT}
      WHERE ($2::timestamptz IS NULL OR f.created_at > $2)
        AND ($3::uuid IS NULL OR f.sweep_id = $3)
      ORDER BY f.created_at DESC LIMIT $1`,
    [opts.limit ?? 50, opts.since ?? null, opts.sweepId ?? null]
  );
}

export interface OpenFlag {
  flag_id: string;
  primary_claim_id: string;
  kind: string;
  /** The start of the rationale; the whole is in the Steward's queued context. */
  rationale: string;
  repeats: number;
  created_at: string;
}

/** How much of each open flag's rationale the sweep briefing carries. */
export const OPEN_FLAG_RATIONALE_CHARS = 200;

/**
 * The flags in a partition no pass has read yet (flagWaitsSql): what the next sweep is briefed with, so it neither repeats a tension
 * already raised nor loses track of one.
 */
export async function openFlagsInScope(scope: PartitionScope): Promise<OpenFlag[]> {
  const rows = await rawQuery<{
    flag_id: string;
    primary_claim_id: string;
    kind: string;
    rationale: string;
    repeats: number;
    created_at: Date;
  }>(
    `WITH scoped AS (
       SELECT subject_id AS claim_id FROM taggings
        WHERE $1::uuid IS NOT NULL AND tag_id = $1::uuid AND subject_kind = 'claim'
       UNION
       SELECT unnest($2::uuid[])
     )
     SELECT f.id AS flag_id, f.primary_claim_id, f.kind, f.rationale, f.repeats, f.created_at
       FROM consistency_flags f
       JOIN claims c ON c.id = f.primary_claim_id AND c.state = 'active'
      WHERE ${flagWaitsSql("f")}
        AND (($1::uuid IS NULL AND $2::uuid[] IS NULL) OR c.id IN (SELECT claim_id FROM scoped))
      ORDER BY f.created_at DESC
      LIMIT 50`,
    [scope.tagId ?? null, scope.claimIds ?? null]
  );
  return rows.map((r) => ({
    ...r,
    rationale: r.rationale.slice(0, OPEN_FLAG_RATIONALE_CHARS),
    repeats: Number(r.repeats),
    created_at: new Date(r.created_at).toISOString(),
  }));
}

export interface AnsweredFlag {
  flag_id: string;
  primary_claim_id: string;
  kind: string;
  /** Every node in the tension, the primary included. */
  claim_ids: string[];
  rationale: string;
  flagged_at: string;
  /** The Steward's answers to it that kept its judgment, oldest first. */
  answers: Array<{ outcome: "no_change" | "disagree"; note: string | null; answered_at: string }>;
}

/** How much of each answered flag's rationale and of its answers' notes the sweep briefing carries. */
export const ANSWERED_FLAG_CHARS = 300;
/** How many answered flags the sweep briefing carries, newest first. */
export const ANSWERED_FLAGS_SHOWN = 50;

/**
 * Flags whose Steward read them and kept its judgment, and whose answer
 * still stands: no node in the tension has a new judgment since the pass
 * that answered, and none has been retired. A pass that changes nothing
 * leaves the assessment as it was, so without these a sweep reads the same
 * two pages and finds the same tension (#1818). Asked for a partition, or
 * for the primaries named in `claimIds`.
 */
export async function answeredFlagsInScope(scope: PartitionScope, limit = ANSWERED_FLAGS_SHOWN): Promise<AnsweredFlag[]> {
  const rows = await rawQuery<Omit<AnsweredFlag, "flagged_at"> & { flagged_at: Date }>(
    `WITH scoped AS (
       SELECT subject_id AS claim_id FROM taggings
        WHERE $1::uuid IS NOT NULL AND tag_id = $1::uuid AND subject_kind = 'claim'
       UNION
       SELECT unnest($2::uuid[])
     )
     SELECT f.id AS flag_id, f.primary_claim_id, f.kind, f.claim_ids::text[] AS claim_ids, f.rationale,
            f.created_at AS flagged_at, said.answers
       FROM consistency_flags f
       JOIN LATERAL (SELECT json_agg(json_build_object('outcome', m.outcome, 'note', m.outcome_note, 'answered_at', m.answered_at)
                                     ORDER BY m.answered_at) AS answers,
                            MAX(m.read_at) AS read_at
                       FROM node_messages m
                      WHERE m.sender_ref = f.id::text AND m.read_at IS NOT NULL
                        AND m.outcome IN ('no_change', 'disagree')) said ON said.answers IS NOT NULL
      WHERE (($1::uuid IS NULL AND $2::uuid[] IS NULL) OR f.primary_claim_id IN (SELECT claim_id FROM scoped))
        AND NOT ${flagWaitsSql("f")}
        -- Against when the pass ended (read_at), not when it answered: a pass may answer and then
        -- record a judgment, and that judgment is the answer's own.
        AND NOT EXISTS (SELECT 1 FROM claims c ${CURRENT_RECORD_JOINS}
                         WHERE c.id = ANY(f.claim_ids)
                           AND (c.state <> 'active' OR ${RECORD_AT} > said.read_at))
      ORDER BY said.read_at DESC
      LIMIT $3`,
    [scope.tagId ?? null, scope.claimIds ?? null, limit]
  );
  return rows.map((r) => ({ ...r, flagged_at: new Date(r.flagged_at).toISOString() }));
}

/** What each variant's funded sweeps found, over a window (#756). */
export interface SweepYield {
  variant: "standard" | "strong";
  /** Completed sweeps of this variant in which the checker ran. */
  sweeps: number;
  /** The assessed nodes those sweeps had in scope. */
  nodes: number;
  /** Their flags whose pass ran and moved the verdict, credence or estimate: flags a Steward upheld. */
  upheld: number;
}

/**
 * The yield of each variant's sweeps over the last `windowDays`: how many
 * of its flags a Steward's pass upheld (moved the judgment, as the
 * precision record reads it), per node read. The evidence the strong
 * variant's expected gain is taken from once both variants have enough
 * sweeps (allocation-service consistencyStrongExpectedGain).
 */
export async function sweepYieldByVariant(windowDays: number): Promise<SweepYield[]> {
  const rows = await rawQuery<{ variant: "standard" | "strong"; sweeps: number; nodes: number; upheld: number }>(
    `WITH s AS (
       SELECT id, variant, claims_in_scope FROM consistency_sweeps
        WHERE status = 'done' AND variant IN ('standard', 'strong')
          AND claims_in_scope >= 2
          AND started_at > now() - make_interval(days => $1)
     )
     SELECT s.variant,
            COUNT(*)::int AS sweeps,
            COALESCE(SUM(s.claims_in_scope), 0)::int AS nodes,
            COALESCE(SUM((SELECT COUNT(*) FROM (${FLAG_SELECT}) fl
                           WHERE fl.sweep_id = s.id AND fl.moved)), 0)::int AS upheld
       FROM s GROUP BY s.variant`,
    [windowDays]
  );
  return (["standard", "strong"] as const).map((variant) => {
    const r = rows.find((x) => x.variant === variant);
    return {
      variant,
      sweeps: Number(r?.sweeps ?? 0),
      nodes: Number(r?.nodes ?? 0),
      upheld: Number(r?.upheld ?? 0),
    };
  });
}

export interface ConsistencyPrecision {
  flagged: number;
  ran: number;
  moved: number;
  repeats: number;
}

/**
 * The checker's track record, for operators (GET /consistency), not for the
 * checker: of the passes its flags asked for, how many ran and how many
 * changed the primary's verdict, credence, estimate or standing. A pass that
 * ran and changed nothing is not a wasted one when the Steward repaired its
 * reasoning or recorded why both verdicts stand, which this count cannot
 * see; read `moved` beside `ran`, never as precision on its own (#745).
 */
export async function consistencyPrecision(opts: { since?: Date | null } = {}): Promise<ConsistencyPrecision> {
  const [row] = await rawQuery<{ flagged: number; ran: number; moved: number; repeats: number }>(
    `SELECT COUNT(*)::int AS flagged,
            COUNT(*) FILTER (WHERE ran)::int AS ran,
            COUNT(*) FILTER (WHERE moved)::int AS moved,
            COALESCE(SUM(repeats), 0)::int AS repeats
       FROM (${FLAG_SELECT} WHERE ($1::timestamptz IS NULL OR f.created_at > $1)) flags`,
    [opts.since ?? null]
  );
  return {
    flagged: Number(row?.flagged ?? 0),
    ran: Number(row?.ran ?? 0),
    moved: Number(row?.moved ?? 0),
    repeats: Number(row?.repeats ?? 0),
  };
}

export async function listSweeps(limit = 20): Promise<Array<{
  id: string;
  tag_id: string | null;
  tag_slug: string | null;
  partition: string;
  status: string;
  claims_in_scope: number;
  flags_raised: number;
  note: string | null;
  started_at: Date;
  finished_at: Date | null;
}>> {
  return rawQuery(
    `SELECT s.id, s.tag_id, t.slug AS tag_slug, s.partition, s.status, s.claims_in_scope,
            s.flags_raised, s.note, s.started_at, s.finished_at
       FROM consistency_sweeps s LEFT JOIN tags t ON t.id = s.tag_id
      ORDER BY s.started_at DESC LIMIT $1`,
    [limit]
  );
}

// ---------------------------------------------------------------------------
// Figures and answers (§II.5, §III.3): candidates for the checker to read
// ---------------------------------------------------------------------------

export interface CutCheck {
  claim_id: string;
  claim_text: string;
  quantity_id: string;
  quantity_text: string;
  direction: "above" | "below";
  value: number;
  credence: number;
  implied: number;
  /** "at_most"/"at_least" when the figure lies beyond the estimate's outermost quantile. */
  implied_bound: "at_most" | "at_least" | null;
  gap: number;
}

export interface AnswerCheck {
  question_id: string;
  question_text: string;
  standing: string;
  answer_id: string;
  answer_text: string;
  answer_status: string | null;
  favored: boolean;
  problem: string;
}

/**
 * Where figures and answers disagree in scope: cut claims whose credence
 * sits further than `minGap` from what their quantity's estimate implies,
 * and questions whose standing does not agree with their answers'
 * assessments. Candidates, not findings: the checker reads both pages
 * before it flags, as it does for anything else.
 */
export async function figureAndAnswerChecks(
  scope: PartitionScope,
  opts: { minGap?: number } = {}
): Promise<{ cuts: CutCheck[]; answers: AnswerCheck[] }> {
  const minGap = opts.minGap ?? 0.15;
  const inScope = `(($1::uuid IS NULL AND $2::uuid[] IS NULL)
      OR EXISTS (SELECT 1 FROM taggings tg WHERE tg.subject_kind = 'claim' AND tg.subject_id = {{node}} AND tg.tag_id = $1::uuid)
      OR {{node}} = ANY(COALESCE($2::uuid[], '{}')))`;
  const params = [scope.tagId ?? null, scope.claimIds ?? null];
  const cutRows = await rawQuery<{
    claim_id: string;
    claim_text: string;
    quantity_id: string;
    quantity_text: string;
    direction: "above" | "below";
    value: number;
    credence: number;
    estimate: QuantityEstimate;
  }>(
    `SELECT qc.claim_id, c.text AS claim_text, qc.quantity_id, q.text AS quantity_text,
            qc.direction, qc.value, a.claim_credence AS credence, qe.estimate
       FROM quantity_cuts qc
       JOIN claims c ON c.id = qc.claim_id AND c.state = 'active'
       JOIN claims q ON q.id = qc.quantity_id AND q.state = 'active'
       JOIN assessments_in_force a ON a.claim_id = qc.claim_id AND a.claim_credence IS NOT NULL
       JOIN quantity_estimates_in_force qe ON qe.claim_id = qc.quantity_id
      WHERE (${inScope.replaceAll("{{node}}", "qc.claim_id")} OR ${inScope.replaceAll("{{node}}", "qc.quantity_id")})${oneCutForClaimSql("qc")}`,
    params
  );
  const cuts: CutCheck[] = [];
  for (const r of cutRows) {
    const implied = impliedProbability(r.estimate, r.direction, r.value);
    if (!implied) continue;
    const gap = credenceGap(r.credence, implied);
    if (gap < minGap) continue;
    const { estimate: _estimate, ...rest } = r;
    cuts.push({
      ...rest,
      implied: Math.round(implied.p * 1000) / 1000,
      implied_bound: implied.bound,
      gap: Math.round(gap * 1000) / 1000,
    });
  }

  const answerRows = await rawQuery<{
    question_id: string;
    question_text: string;
    standing: string;
    favored_ids: string[];
    answer_id: string;
    answer_text: string;
    answer_status: string | null;
  }>(
    `SELECT q.id AS question_id, q.text AS question_text, qa.standing,
            qa.favored_claim_ids::text[] AS favored_ids,
            c.id AS answer_id, c.text AS answer_text, a.status AS answer_status
       FROM claims q
       JOIN question_assessments_in_force qa ON qa.claim_id = q.id
       JOIN claim_relationships r ON r.parent_claim_id = q.id AND r.relation_type = 'answers'
       JOIN claims c ON c.id = r.child_claim_id AND c.state = 'active'
       LEFT JOIN assessments_in_force a ON a.claim_id = c.id
      WHERE q.kind = 'question' AND q.state = 'active' AND ${inScope.replaceAll("{{node}}", "q.id")}`,
    params
  );
  const answers: AnswerCheck[] = [];
  for (const r of answerRows) {
    const favored = r.favored_ids.includes(r.answer_id);
    let problem: string | null = null;
    if (favored && (r.answer_status === "doubtful" || r.answer_status === "contradicted")) {
      problem = `favored by a question that is ${r.standing}, while the answer is ${r.answer_status}`;
    } else if (favored && r.standing === "answered" && r.answer_status && r.answer_status !== "verified" && r.answer_status !== "supported") {
      problem = `the question is answered by it, while the answer is only ${r.answer_status}`;
    } else if (!favored && r.answer_status === "verified" && (r.standing === "open" || r.standing === "unknown")) {
      problem = `verified, while the question is ${r.standing} and does not favor it`;
    }
    if (!problem) continue;
    const { favored_ids: _favored, ...rest } = r;
    answers.push({ ...rest, favored, problem });
  }
  return { cuts, answers };
}
