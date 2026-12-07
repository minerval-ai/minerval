/**
 * Where a piece of work someone set going has got to, as they follow it
 * live: a contribution (`GET /contributions/:id?progress=true`) and an
 * assessment order (`GET /orders/:id?progress=true`). The Assistant's card
 * for an action it ran shows these as they change
 * (web/app/ask/WorkProgress.tsx).
 *
 * A contribution goes through up to two runs a person can watch: the
 * Contribution Reviewer's review (contributions.review_run_id, the latest
 * attempt's), and, for a node proposal accepted with its assessment paid
 * for, the Steward's first pass on the node it became (the order the
 * proposal's charge funded, assessment_orders.contribution_id). An order's
 * Steward run carries the order's id as its job (workers/order-pipeline.ts).
 * Each run is read under the run log's own rule (run-view-service.ts): a run
 * the reader may not read shows its times and nothing of what it did.
 */
import { rawQuery } from "../db/client.js";
import { getClaimCards, type ClaimCard } from "./claim-card-service.js";
import { getRunActivity, type RunActivity, type RunReader } from "./run-view-service.js";
import { outcomeClause, type PassOutcome } from "../llm/agents/pass-outcome.js";

/** A Steward pass an order bought, as it goes. */
export interface PassProgress {
  order_id: string;
  /** pending | running | done | cancelled | failed */
  status: string;
  /** What the pass concluded, in a clause; null while it is open. */
  outcome: string | null;
  started_at: string | null;
  completed_at: string | null;
  /** The Steward's run for it; null until one has opened. */
  run: RunActivity | null;
}

export interface ContributionProgress {
  /**
   * waiting_for_review: no review is running (none has started, or an
   * attempt ended without a decision and the next waits its turn).
   * reviewing: the Reviewer's run is open. Otherwise the review status.
   */
  stage: "waiting_for_review" | "reviewing" | "accepted" | "rejected" | "escalated" | "human_review" | "checking";
  /** The Reviewer's latest run on it; null until one has opened. */
  review: RunActivity | null;
  /** The node it is about or became, as its card reads now; null while a proposal waits. */
  node: ClaimCard | null;
  /** The first assessment its charge paid for; null where none was. */
  assessment: PassProgress | null;
}

export interface OrderProgress {
  /** The node the order is for, as its card reads now. */
  node: ClaimCard | null;
  assessment: PassProgress;
}

/** How many of a run's latest model turns a progress read carries. */
const TURNS = 6;

interface OrderRow {
  id: string;
  status: string;
  outcome: PassOutcome | null;
  started_at: Date | null;
  completed_at: Date | null;
  run_id: string | null;
}

const ORDER_SELECT = `SELECT o.id, o.status, o.outcome, o.started_at, o.completed_at,
              (SELECT r.id FROM agent_runs r
                WHERE r.job_id = o.id AND r.agent = 'steward'
                ORDER BY r.started_at DESC LIMIT 1) AS run_id
         FROM assessment_orders o`;

async function passOf(order: OrderRow, reader: RunReader): Promise<PassProgress> {
  return {
    order_id: order.id,
    status: order.status,
    outcome: order.outcome ? outcomeClause(order.outcome) : null,
    started_at: order.started_at ? new Date(order.started_at).toISOString() : null,
    completed_at: order.completed_at ? new Date(order.completed_at).toISOString() : null,
    run: order.run_id ? await getRunActivity(order.run_id, { ...reader, limit: TURNS }) : null,
  };
}

async function cardOf(id: string | null): Promise<ClaimCard | null> {
  if (!id) return null;
  return (await getClaimCards([id])).get(id) ?? null;
}

export async function getContributionProgress(
  c: { id: string; claimId: string | null; reviewStatus: string; reviewRunId?: string | null },
  reader: RunReader
): Promise<ContributionProgress> {
  const [review, node, orders] = await Promise.all([
    c.reviewRunId ? getRunActivity(c.reviewRunId, { ...reader, limit: TURNS }) : Promise.resolve(null),
    cardOf(c.claimId),
    rawQuery<OrderRow>(`${ORDER_SELECT} WHERE o.contribution_id = $1 ORDER BY o.created_at DESC LIMIT 1`, [c.id]),
  ]);
  const stage: ContributionProgress["stage"] =
    c.reviewStatus === "pending"
      ? review && !review.finished_at
        ? "reviewing"
        : "waiting_for_review"
      : (c.reviewStatus as ContributionProgress["stage"]);
  return { stage, review, node, assessment: orders[0] ? await passOf(orders[0], reader) : null };
}

export async function getOrderProgress(
  order: { id: string; claimId: string },
  reader: RunReader
): Promise<OrderProgress | null> {
  const [rows, node] = await Promise.all([
    rawQuery<OrderRow>(`${ORDER_SELECT} WHERE o.id = $1`, [order.id]),
    cardOf(order.claimId),
  ]);
  if (!rows[0]) return null;
  return { node, assessment: await passOf(rows[0], reader) };
}
