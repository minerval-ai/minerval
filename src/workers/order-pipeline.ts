/**
 * Express lane — the assessment-order dispatcher.
 *
 * A paid order is a purchase, not a request: it never waits behind the
 * background importance-ordered drain. The runner checks this lane FIRST on
 * every tick (local-runner.ts), so an order's dispatch latency is one tick,
 * not a queue position. Background work uses whatever capacity is left.
 *
 * Charge-at-start, settle-at-finish: the order's CAP is debited HERE,
 * immediately before the Steward run begins — a pending order was never
 * charged and cancels free — and after the run the metered cost settles
 * against the cap, crediting back the unused fraction. The order IS the
 * funded action: no side records are needed for the allocation core (an
 * order buys this run, nothing about future scheduling).
 * A transient failure requeues the order WITH its charge intact (the retry
 * must not double-charge); a genuine failure refunds and fails the order.
 *
 * The run itself is a normal Steward run with the ordering user attributed
 * (usage context: userId + jobId=order id, so per-order cost is queryable
 * from llm_usage), and the claim's queue slot is claimed/released with the
 * same guarded transitions as the background drain — the two lanes can never
 * run one claim twice concurrently.
 */
import { refundsPayer } from "../llm/agents/pass-outcome.js";
import { rawQuery } from "../db/client.js";
import { runClaimSteward } from "../llm/agents/claim-steward.js";
import { runAtLabel, runWithUsageContext, withPassBudget } from "../llm/usage-context.js";
import { STEWARD_SUCCESS_CLEAR_SET, stewardReleaseSet, stewardSlot, withStewardLease } from "../services/steward-lease.js";
import { loadConfig } from "../config.js";
import { LlmBudgetExceededError, isTransientApiError } from "../llm/errors.js";
import {
  chargeOwls,
  recordOwlEntry,
  settleMeteredCharge,
  OWL_REASONS,
} from "../services/owl-ledger-service.js";
import { microUsdToOwls, owlsToMicroUsd } from "../services/owl.js";
import { enqueueClaimPipeline } from "../services/queue-service.js";

interface OrderRow {
  id: string;
  user_id: string;
  claim_id: string;
  contribution_id: string | null;
  price_micro_usd: number;
  charge_entry_id: string | null;
  /** The label the order was placed at; the pass it buys runs at it (src/labels.ts). */
  sensitivity_label: string;
}

export type OrderDrainStatus =
  | "processed"
  | "empty"
  | "budget"
  | "transient"
  /** The claim is mid-run on the other lane; the order stays pending. */
  | "busy";

export interface OrderProcessResult {
  status: OrderDrainStatus;
  orderId?: string;
  claimId?: string;
  ok?: boolean;
  error?: string;
}

/** Return an order to the pending lane (keeping any charge for the retry). */
async function requeueOrder(orderId: string): Promise<void> {
  await rawQuery(
    `UPDATE assessment_orders
        SET status = 'pending', started_at = NULL
      WHERE id = $1 AND status = 'running'`,
    [orderId]
  );
}

/**
 * Release a claim slot this dispatcher claimed. Guarded on the slot still
 * being 'running': a message that re-pended the claim mid-run must keep its
 * pending slot (#182), same as the background drain's success path.
 */
async function releaseClaim(claimId: string, state: string): Promise<void> {
  const slot = await stewardSlot(claimId);
  await rawQuery(
    `UPDATE ${slot.rel}
        SET ${stewardReleaseSet("$2")},
            updated_at = now()
      WHERE ${slot.is("$1")}`,
    [claimId, state]
  );
}

/**
 * Dispatch the oldest pending order: charge, stake, run the Steward, settle.
 * Returns 'empty' when the lane is clear and 'busy' when the order's claim is
 * currently running on the background lane (retry next tick).
 */
export async function processNextOrderTask(
  opts: { model?: string } = {}
): Promise<OrderProcessResult> {
  const config = loadConfig();
  // A paid order always gets the strong model when one is configured — the
  // buyer is paying for the real thing. Caller override (harness) wins.
  const model =
    opts.model ?? (config.stewardStrongModel || config.stewardModel);

  // No checkBudget() pre-check here. The process-wide breaker scopes to
  // UNATTRIBUTED work (budget-tracker.ts), and an order runs as its buyer;
  // checked out here, outside that usage context, it read the background
  // lane's counters and refused paid orders whenever unpaid work had spent
  // the hour. The order's own cap is its bound.

  const orders = await rawQuery<OrderRow>(
    `UPDATE assessment_orders
        SET status = 'running', started_at = now()
      WHERE id = (
        SELECT o.id FROM assessment_orders o
         WHERE o.status = 'pending'
           -- An order whose node is mid-pass at its own label waits without
           -- holding up the orders behind it: dispatchOrder would only find
           -- the slot busy and put it back, and the oldest-first pick would
           -- take the same order again on every tick.
           AND NOT EXISTS (
             SELECT 1 FROM claims c
              WHERE c.id = o.claim_id
                AND c.sensitivity_label = o.sensitivity_label
                AND c.steward_state = 'running'
                AND c.stewarded_at > now() - interval '15 minutes'
           )
         ORDER BY o.created_at ASC
         LIMIT 1
         FOR UPDATE OF o SKIP LOCKED
      )
      RETURNING id, user_id, claim_id, contribution_id, price_micro_usd,
                charge_entry_id, sensitivity_label`
  );
  if (orders.length === 0) return { status: "empty" };
  const order = orders[0]!;
  // The pass runs at the label of the order that buys it (src/labels.ts).
  return runAtLabel(order.sensitivity_label, `assessment order ${order.id}`, () =>
    dispatchOrder(order, model)
  );
}

/** Charge, run and settle one order this dispatcher has claimed. */
async function dispatchOrder(order: OrderRow, model: string): Promise<OrderProcessResult> {
  const config = loadConfig();

  // Claim the claim's queue slot so the background lane can't double-run it.
  // (A slot stuck 'running' >15m is a crashed worker, reclaimable like the
  // background drain does.) The prior state rides along so paths that never
  // run the Steward can put the slot back exactly as found.
  // The slot is the node's own row for an order at the node's label, and
  // this label's row in steward_slots for an order at another label that
  // reads the node (steward-lease.ts): an internal assessment of a public
  // claim neither waits on a public pass nor holds one up.
  const slot = await stewardSlot(order.claim_id, { ensure: true });
  const claimed = await rawQuery<{
    id: string;
    prior_state: string;
    decomposition_status: string;
  }>(
    slot.own
      ? `UPDATE claims c
        SET steward_state = 'running', stewarded_at = now(),
            steward_requeued = false
       FROM (SELECT id, steward_state AS prior_state FROM claims WHERE id = $1) prior
      WHERE c.id = prior.id AND c.state = 'active'
        AND (c.steward_state <> 'running'
             OR c.stewarded_at < now() - interval '15 minutes')
      RETURNING c.id, prior.prior_state, c.decomposition_status`
      : `UPDATE steward_slots c
        SET steward_state = 'running', stewarded_at = now(),
            steward_requeued = false
       FROM (SELECT claim_id, steward_state AS prior_state FROM steward_slots WHERE ${slot.is("$1")}) prior
      WHERE ${slot.is("prior.claim_id", "c")} AND ${slot.active("c")}
        AND (c.steward_state <> 'running'
             OR c.stewarded_at < now() - interval '15 minutes')
      RETURNING c.claim_id AS id, prior.prior_state,
                (SELECT node.decomposition_status FROM claims node WHERE node.id = c.claim_id) AS decomposition_status`,
    [order.claim_id]
  );
  if (claimed.length === 0) {
    // Mid-run on the other lane (or no longer active). Requeue and let the
    // next tick see the fresh state; if the claim got assessed meanwhile,
    // the order still runs as a reassessment with that context.
    await requeueOrder(order.id);
    return { status: "busy", orderId: order.id, claimId: order.claim_id };
  }
  const priorState = claimed[0]!.prior_state;

  // Charge at the moment the work starts — unless this order was pre-paid
  // (an accepted claim proposal's charge funded it) or already charged by a
  // previous transiently-failed attempt.
  if (!order.charge_entry_id) {
    const priceOwls = microUsdToOwls(Number(order.price_micro_usd));
    // Idempotent per order: a retry whose first attempt crashed after
    // debiting but before persisting charge_entry_id finds the existing
    // charge instead of debiting again.
    const { charged, entryId } = await chargeOwls({
      userId: order.user_id,
      priceOwls,
      op: "assessment",
      claimId: order.claim_id,
      idempotencyKey: `charge:order:${order.id}`,
    });
    if (!charged) {
      // Balance drained between order creation and dispatch. Fail the order
      // (never charged) and put the claim slot back exactly as found.
      await releaseClaim(order.claim_id, priorState);
      await rawQuery(
        `UPDATE assessment_orders
            SET status = 'failed', completed_at = now(),
                error = 'Owl balance no longer covers the assessment price'
          WHERE id = $1`,
        [order.id]
      );
      return {
        status: "processed",
        orderId: order.id,
        claimId: order.claim_id,
        ok: false,
        error: "insufficient owls",
      };
    }
    await rawQuery(
      `UPDATE assessment_orders SET charge_entry_id = $2 WHERE id = $1`,
      [order.id, entryId]
    );
    order.charge_entry_id = entryId;
  }

  // A claim that was never stewarded needs its first full pass, not a
  // re-assessment — the order may arrive before the background lane ever
  // touched it (that's the point).
  // A first pass structures the node, which is its own label's Steward's to
  // do: an order at another label is always a pass on the node as it stands.
  const virgin = slot.own && claimed[0]!.decomposition_status === "pending";
  const trigger = virgin ? "structure_and_assess" : "user_order";
  const context = virgin
    ? "A user ordered an assessment of this claim (paid). This is its first " +
      "Steward pass: structure and assess it."
    : "A user ordered a (re)assessment of this claim (paid). Re-examine the " +
      "evidence with fresh eyes and record a current assessment.";

  try {
    const { value: outcome, billedMicroUsd } = await withStewardLease(
      { claimId: order.claim_id, slot },
      () =>
        runWithUsageContext({ userId: order.user_id, jobId: order.id }, () =>
          // The pass works to the paid-assessment budget, not the buyer's
          // cap: the buyer pays at most the cap and the platform absorbs
          // the rest, so the cap never starves the work.
          withPassBudget(
            {
              microUsd: Math.max(
                owlsToMicroUsd(config.paidAssessmentBudgetOwls),
                Number(order.price_micro_usd)
              ),
              source: "the budget for a paid assessment",
            },
            () => runClaimSteward({ trigger, claimId: order.claim_id, context, model, tier: "strong" })
          )
        )
    );

    // A pass that ended without a conclusion for a reason on the platform's
    // side (cut off at the output limit, or a concluding tool failing with
    // the platform's own error) is not the buyer's to pay for: refunded
    // whole, as a thrown failure is (#1027). Any other ending settles at the
    // meter: the work was done, and the outcome says what came of it.
    if (refundsPayer(outcome)) {
      await recordOwlEntry({
        userId: order.user_id,
        amountMicroUsd: Number(order.price_micro_usd),
        reason: OWL_REASONS.refund,
        op: "assessment",
        claimId: order.claim_id,
        idempotencyKey: `refund:order:${order.id}`,
      });
    } else {
      // The quoted figure was a cap, not a price: return whatever the metered
      // cost-plus run didn't use. Ran over the cap? The overage is ours — the
      // buyer's ceiling holds. Idempotent per order, so a crash between here
      // and the status write can't double-credit on retry.
      await settleMeteredCharge({
        userId: order.user_id,
        capMicroUsd: Number(order.price_micro_usd),
        meteredMicroUsd: billedMicroUsd,
        settleKey: `order:${order.id}`,
        op: "assessment",
        claimId: order.claim_id,
      }).catch(() => {
        // A missed settlement favours the platform and must not fail the run.
      });
    }

    await releaseClaim(order.claim_id, "done");
    await rawQuery(
      `UPDATE ${slot.rel} SET ${STEWARD_SUCCESS_CLEAR_SET} WHERE ${slot.is("$1")}`,
      [order.claim_id]
    );
    // A first pass onboards the node, as the claim pipeline would have: an
    // accepted proposal's node is handed to its order and not to the
    // pipeline (intake-service.ts), so the pass that structured it says so.
    if (virgin) {
      await rawQuery(
        `UPDATE claims SET decomposition_status = 'complete', updated_at = now()
          WHERE id = $1 AND decomposition_status = 'pending'`,
        [order.claim_id]
      );
    }
    await rawQuery(
      `UPDATE assessment_orders
          SET status = 'done', completed_at = now(), error = NULL, outcome = $2::jsonb
        WHERE id = $1`,
      [order.id, JSON.stringify({ ...outcome, refunded: refundsPayer(outcome) })]
    );
    return { status: "processed", orderId: order.id, claimId: order.claim_id, ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    if (err instanceof LlmBudgetExceededError || isTransientApiError(err)) {
      // Not the order's fault: requeue with the charge intact for the retry.
      await releaseClaim(order.claim_id, "pending");
      await requeueOrder(order.id);
      return {
        status: err instanceof LlmBudgetExceededError ? "budget" : "transient",
        orderId: order.id,
        claimId: order.claim_id,
        ok: false,
        error: msg,
      };
    }

    // Genuine failure: the user must not pay for it. Refund (idempotent per
    // order) and fail the order; the claim returns to the background queue.
    await releaseClaim(order.claim_id, "pending");
    await recordOwlEntry({
      userId: order.user_id,
      amountMicroUsd: Number(order.price_micro_usd),
      reason: OWL_REASONS.refund,
      op: "assessment",
      claimId: order.claim_id,
      idempotencyKey: `refund:order:${order.id}`,
    });
    await rawQuery(
      `UPDATE assessment_orders
          SET status = 'failed', completed_at = now(), error = $2
        WHERE id = $1`,
      [order.id, msg]
    );
    // A node that was never onboarded was handed to this order alone
    // (intake-service.ts): it goes to the claim pipeline now, so it is not
    // left with no first pass coming.
    if (virgin) {
      await enqueueClaimPipeline({ claimId: order.claim_id, jobId: "steward" }).catch((e) =>
        console.error(`[orders] onboarding ${order.claim_id} after a failed first pass failed:`, e)
      );
    }
    return {
      status: "processed",
      orderId: order.id,
      claimId: order.claim_id,
      ok: false,
      error: msg,
    };
  }
}

/** How many orders are waiting on the express lane. */
export async function pendingOrderCount(): Promise<number> {
  const [row] = await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM assessment_orders WHERE status = 'pending'`
  );
  return row?.n ?? 0;
}
