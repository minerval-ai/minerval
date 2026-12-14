/**
 * Whether a node's Steward has reviewed an instance (§VII.4).
 *
 * Any admin that reads a source may record where it states a node, on any
 * node (instance-tools.ts). The instance is live on the node's page at
 * once, but which instances the page carries is the node's Steward's
 * judgment (§II.7), so until the Steward has reviewed it the page says so,
 * and the Steward is told with a note in the node's inbox.
 *
 * - Recording. An instance the node's own Steward records is reviewed when
 *   it is recorded. One recorded by anyone else through the record tools
 *   (record_claim_instance, record_question_instance, record_estimate,
 *   record_argument_instance) is not, and its recording is noted to the
 *   node's inbox (noteInstanceRecorded). Every other path that writes an
 *   instance records it reviewed, by the columns' default (schema.ts).
 * - Reviewing. The Steward reviews an instance by correcting, detaching,
 *   reattaching or ordering it, by placing or dismissing a passage, or by
 *   naming it in set_instance_order's reviewed_instance_ids, which reviews
 *   it with no other change.
 *
 * The note is unpaid: it waits in the inbox for the node's next pass, and
 * opens no work of its own. One run recording several instances on one
 * node sends one note, which grows as the run records more.
 */
import { rawQuery, withTransaction } from "../db/client.js";
import { currentLabel, getUsageContext } from "../llm/usage-context.js";

/** The trigger of the note an instance's recording sends to its node. */
export const INSTANCE_RECORDED_TRIGGER = "instance_recorded";

/** Who a review is recorded as (claim_instances.reviewed_by). */
export const STEWARD_REVIEWER = "claim_steward";

/** The agent name a Steward's run carries (claim-steward.ts, withAgent). */
const STEWARD_AGENT = "steward";

/**
 * Whether this run is the Steward of `nodeId`: a Steward run on that node,
 * or a caller outside any agent's run, which the record tools also treat as
 * the Steward (steward-ownership.ts, instanceRecorder).
 */
export function runStewardsNode(nodeId: string): boolean {
  const ctx = getUsageContext();
  if (ctx.agent && ctx.agent !== STEWARD_AGENT) return false;
  return !ctx.claimId || ctx.claimId === nodeId;
}

/** The review columns for an instance this run records on `nodeId`. */
export function reviewOnRecord(nodeId: string): { reviewedAt: Date | null; reviewedBy: string | null } {
  return runStewardsNode(nodeId)
    ? { reviewedAt: new Date(), reviewedBy: STEWARD_REVIEWER }
    : { reviewedAt: null, reviewedBy: null };
}

/** The review fields a read serves with an instance. */
export function reviewView(row: { reviewed_at: Date | string | null; reviewed_by: string | null }): {
  reviewed: boolean;
  reviewed_at: string | null;
  reviewed_by: string | null;
} {
  return {
    reviewed: row.reviewed_at !== null,
    reviewed_at: row.reviewed_at === null ? null : new Date(row.reviewed_at).toISOString(),
    reviewed_by: row.reviewed_by,
  };
}

/** The SQL that marks claim_instances rows reviewed by the Steward, for `WHERE id = ANY($1)`. */
const MARK_CLAIM_SQL = `UPDATE claim_instances SET reviewed_at = now(), reviewed_by = '${STEWARD_REVIEWER}'
  WHERE id = ANY($1::uuid[]) AND reviewed_at IS NULL`;
const MARK_ARGUMENT_SQL = `UPDATE argument_instances SET reviewed_at = now(), reviewed_by = '${STEWARD_REVIEWER}'
  WHERE id = ANY($1::uuid[]) AND reviewed_at IS NULL`;

/** Mark claim, question or quantity instances reviewed by the Steward. An instance already reviewed keeps its review. */
export async function markClaimInstancesReviewed(ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await rawQuery(MARK_CLAIM_SQL, [ids]);
}

/** Mark argument instances reviewed by the Steward. */
export async function markArgumentInstancesReviewed(ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await rawQuery(MARK_ARGUMENT_SQL, [ids]);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Review instances of `nodeId` with no other change: claim, question and
 * quantity instances on the node, and instances of the node's arguments.
 * Returns which ids it reviewed (or found already reviewed) and which name
 * no instance of the node; nothing is written for those.
 */
export async function reviewNodeInstances(
  nodeId: string,
  ids: readonly string[]
): Promise<{ reviewed: string[]; already: string[]; foreign: string[] }> {
  const wanted = [...new Set(ids.map((v) => String(v).trim()))];
  const valid = wanted.filter((id) => UUID_RE.test(id));
  const claimRows = valid.length
    ? await rawQuery<{ id: string; reviewed_at: Date | null }>(
        `SELECT id, reviewed_at FROM claim_instances WHERE claim_id = $1 AND id = ANY($2::uuid[])`,
        [nodeId, valid]
      )
    : [];
  const argRows = valid.length
    ? await rawQuery<{ id: string; reviewed_at: Date | null }>(
        `SELECT ai.id, ai.reviewed_at
           FROM argument_instances ai LEFT JOIN arguments a ON a.id = ai.argument_id
          WHERE ai.id = ANY($2::uuid[]) AND COALESCE(a.claim_id, ai.claim_id) = $1`,
        [nodeId, valid]
      )
    : [];
  const found = new Set([...claimRows, ...argRows].map((r) => r.id));
  const already = [...claimRows, ...argRows].filter((r) => r.reviewed_at !== null).map((r) => r.id);
  await markClaimInstancesReviewed(claimRows.filter((r) => r.reviewed_at === null).map((r) => r.id));
  await markArgumentInstancesReviewed(argRows.filter((r) => r.reviewed_at === null).map((r) => r.id));
  return {
    reviewed: [...claimRows, ...argRows].filter((r) => r.reviewed_at === null).map((r) => r.id),
    already,
    foreign: wanted.filter((id) => !found.has(id)),
  };
}

/** How many live instances of `nodeId` (its own and its arguments') its Steward has not reviewed. */
export async function unreviewedInstanceCount(nodeId: string): Promise<number> {
  const [row] = await rawQuery<{ n: number }>(
    `SELECT (SELECT count(*) FROM claim_instances
              WHERE claim_id = $1 AND detached_at IS NULL AND reviewed_at IS NULL)
          + (SELECT count(*) FROM argument_instances ai JOIN arguments a ON a.id = ai.argument_id
              WHERE a.claim_id = $1 AND ai.reviewed_at IS NULL) AS n`,
    [nodeId]
  );
  return Number(row?.n ?? 0);
}

/** The pass-brief line naming the node's unreviewed instances, or "" when there are none. */
export async function unreviewedInstancesNote(nodeId: string): Promise<string> {
  const n = await unreviewedInstanceCount(nodeId).catch(() => 0);
  if (n === 0) return "";
  return (
    `${n} instance${n === 1 ? "" : "s"} on this node ${n === 1 ? "was" : "were"} recorded by other agents and ` +
    `${n === 1 ? "has" : "have"} not been reviewed by you: the page marks ${n === 1 ? "it" : "them"} as not yet ` +
    `reviewed by the node's Steward. get_claim_instances shows each instance's review (reviewed false), and ` +
    `get_argument with instances shows an argument's.`
  );
}

function head(text: string | null | undefined, max = 300): string {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** Who recorded the instance, in the receiving Steward's terms. */
function recorderWords(recordedBy: string): string {
  const ctx = getUsageContext();
  if ((ctx.agent === STEWARD_AGENT || recordedBy === "claim_steward") && ctx.claimId) {
    return `the Steward of node ${ctx.claimId}`;
  }
  const words: Record<string, string> = {
    researcher: "the Researcher",
    curator: "the Curator",
    consistency_checker: "the Consistency Checker",
    contribution_reviewer: "the Contribution Reviewer",
    dispute_arbitrator: "the Dispute Arbitrator",
    audit: "the Audit Agent",
    redactor: "the Redactor",
  };
  return words[recordedBy] ?? recordedBy.replace(/_/g, " ");
}

export interface RecordedInstance {
  /** The node whose page carries the instance (for an argument instance, the argument's node). */
  nodeId: string;
  instanceId: string;
  /** "claim", "question", "quantity" or "argument": what kind of instance it is. */
  kind: "claim" | "question" | "quantity" | "argument";
  /** For an argument instance, the argument's name or id. */
  argument?: string | null;
  sourceTitle: string | null;
  sourceUrl: string | null;
  passage: string;
  /** The stance or role as recorded. */
  stance: string;
  recordedBy: string;
}

/**
 * Tell the node's Steward that an instance was recorded on its node by
 * someone else: a note in the node's inbox, unpaid, read on the node's
 * next pass. One run's recordings on one node share one note: while it is
 * unread, each further instance is added to it. Nothing is sent when this
 * run is the node's Steward, or the node is not active.
 */
export async function noteInstanceRecorded(inst: RecordedInstance): Promise<void> {
  if (runStewardsNode(inst.nodeId)) return;
  const ctx = getUsageContext();
  // One note per recording run and node. A run is named by its run id, or
  // the job it runs for; with neither, each recording is a note of its own.
  const runRef = ctx.runId ? `run:${ctx.runId}` : ctx.jobId ? `job:${ctx.jobId}` : null;
  const what =
    inst.kind === "argument"
      ? `an instance of argument ${inst.argument ?? ""}`.trim()
      : inst.kind === "question"
        ? "a question instance"
        : inst.kind === "quantity"
          ? "a figure for this quantity"
          : "a claim instance";
  const source = inst.sourceTitle
    ? `"${head(inst.sourceTitle, 160)}"${inst.sourceUrl ? ` (${inst.sourceUrl})` : ""}`
    : inst.sourceUrl ?? "a source";
  const entry =
    `- ${what}, instance ${inst.instanceId}: ${source}, ${inst.stance}` +
    (inst.passage.trim() ? `: "${head(inst.passage)}"` : "");
  const label = currentLabel();
  await withTransaction(async (tx) => {
    if (runRef) {
      // Two recordings in one run can run side by side; one note between them.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`instance-note:${inst.nodeId}:${runRef}`]);
      const [open] = await tx.query<{ id: string }>(
        `SELECT id FROM node_messages
          WHERE node_id = $1 AND trigger = $2 AND sender_ref = $3 AND sensitivity_label = $4
            AND read_at IS NULL AND answered_at IS NULL
          ORDER BY created_at DESC LIMIT 1`,
        [inst.nodeId, INSTANCE_RECORDED_TRIGGER, runRef, label]
      );
      if (open) {
        await tx.query(`UPDATE node_messages SET body = body || E'\\n' || $2 WHERE id = $1`, [open.id, entry]);
        return;
      }
    }
    const body =
      `${recorderWords(inst.recordedBy)} recorded where a source states this node. Each instance below ` +
      `is live on the node's page now, marked as not yet reviewed by its Steward until you review it: ` +
      `correcting, detaching, reattaching or ordering an instance reviews it, and set_instance_order's ` +
      `reviewed_instance_ids reviews it with no other change.\n${entry}`;
    await tx.query(
      `INSERT INTO node_messages (node_id, trigger, sender_kind, sender_ref, body, paid, sensitivity_label)
       SELECT $1, $2, 'system', $3, $4, false, $5::text
        WHERE EXISTS (SELECT 1 FROM claims WHERE id = $1 AND state = 'active')`,
      [inst.nodeId, INSTANCE_RECORDED_TRIGGER, runRef, body, label]
    );
  });
}
