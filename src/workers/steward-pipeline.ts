/**
 * Steward executor — the drain over the ACTION LEDGER.
 *
 * The Steward is NOT an SQS/in-memory message queue, and the pending set is
 * not a queue in the FIFO sense either: a claim's `steward_state` column
 * marks it a CANDIDATE (`enqueueSteward` sets 'pending' and materializes
 * its assess/reassess action rows), and each executor pass runs whatever
 * the ledger says is covered (action-service.ts): most-backed sibling wins
 * its exclusion group, the winning variant picks the model tier, the
 * metered cost is consumed pro rata from the covering allocations. What to
 * value and what to fund is decided upstream, by each mandate's valuer and
 * allocator; this file deliberately contains NO selection judgment. When
 * nothing is covered it invites the General mandate's allocator once, then
 * rests. Everything unfunded simply waits as an embedded stub. One
 * mechanism in dev and prod.
 *
 * Why this shape:
 *  - The executor is a dumb loop over covered rows, so "why did this run"
 *    is always answerable from the ledger alone — no hidden ordering.
 *  - Spend is bounded by each mandate's pace + the LLM budget
 *    tracker (token/call limits), not by a per-process run counter that
 *    would permanently wedge a long-lived worker. Deployments with no
 *    General mandate seeded (dev, tests) fall back to direct budgeted
 *    runs under backgroundDailyBudgetOwls.
 *  - `FOR UPDATE SKIP LOCKED` + atomic action claiming make it safe for
 *    several prod tasks to drain concurrently (a rolling deploy runs two).
 *    That holds only because 'pending' means no run is live: a message for
 *    a running claim sets `steward_requeued` rather than re-pending it
 *    (#482). A live run heartbeats its lease, so only a 'running' claim
 *    whose lease is >15m old (crashed worker) is reclaimable.
 *
 * Failure handling (#97): a failed Steward run is classified, not blindly parked.
 * Budget-tracker and transient API/infra failures (billing/credit outage,
 * rejected credentials, 429, 5xx, network) return the claim to 'pending' untouched — they are not the
 * claim's fault. Only genuine logic errors count against `steward_attempts`, and
 * a claim parks as 'error' only after MAX_STEWARD_ATTEMPTS of them. A run of
 * consecutive transient failures trips a circuit breaker that stops the drain,
 * so a credit outage can never again silently strand half the graph as 'error'.
 *
 * A covered pass a platform fault stops leaves its ledger row waiting, with
 * the fault's class on it, and the funded rows of its kind and tier wait
 * with it (#971; action-service.ts releaseAction, deployment-fault.ts). When
 * the fault is the deployment's (a provider account out of credits, a
 * rejected key) the drain goes on to whatever else is covered, since the
 * other tier or the other lanes may run on a provider that is healthy.
 *
 * A provider's 400 is a genuine error of the one node, until several nodes in
 * a row have met the same one with no pass served between them. Then it is the
 * platform's request that is broken, and it is handled as a platform fault
 * from there on (#1822; request-fault.ts).
 */
import { rawQuery } from "../db/client.js";
import { runClaimSteward } from "../llm/agents/claim-steward.js";
import { reportUnconcludedPass } from "../services/pass-outcome-service.js";
import { loadConfig } from "../config.js";
import { checkBudget } from "../llm/budget-tracker.js";
import { LlmBudgetExceededError, isTransientApiError } from "../llm/errors.js";
import { AT_ANY_LABEL, getGeneralMandate } from "../services/allocation-policy-service.js";
import {
  actionBudgetMicroUsd,
  actionWaitingOn,
  claimAction,
  completeAction,
  largestActionFunder,
  nextRunnableAction,
  releaseAction,
  type RunnableAction,
} from "../services/action-service.js";
import { runAtLabel, runWithUsageContext, withPassBudget, type RunFunding } from "../llm/usage-context.js";
import { commissionFollowUps } from "../services/petition-service.js";

/** The budget a lane sets on a Steward pass, or none. */
type PassBudgetInput = { microUsd: number; source: string; funding?: RunFunding } | null;
import { STEWARD_ERROR_REASON_LABELS, classifyStewardFailure } from "../services/steward-park-reason.js";
import { isDeploymentFaultReason, PlatformFaultStop, type PlatformFaultReason } from "../services/deployment-fault.js";
import { noteDeploymentFault, noteRequestFault } from "../services/deployment-fault-service.js";
import { requestFaultSince } from "../services/request-fault.js";
import {
  MAX_STEWARD_ATTEMPTS,
  STEWARD_LEASE_STALE_MINUTES,
  STEWARD_SUCCESS_CLEAR_SET,
  parksAtOnce,
  reportStewardPark,
  stewardReleaseSet,
  stewardSlot,
  withStewardLease,
  type StewardSlot,
} from "../services/steward-lease.js";

interface StewardTaskRow {
  id: string;
  steward_trigger: string | null;
  steward_attempts: number | null;
}

/** A claim the fallback lane took, with the label its pass runs at. */
interface FallbackTaskRow extends StewardTaskRow {
  sensitivity_label: string;
}

// If this many claims in a row fail transiently, the API itself is down (e.g. a
// credit outage): stop the drain instead of hammering it and re-parking work.
const TRANSIENT_CIRCUIT_BREAK = 5;

export type StewardDrainStatus =
  | "processed"
  | "empty"
  | "budget"
  // A transient API failure (billing/credit/429/5xx/network). The claim was
  // returned to the queue untouched — it is not the claim's fault (#97).
  | "transient";

export interface StewardProcessResult {
  status: StewardDrainStatus;
  claimId?: string;
  trigger?: string;
  ok?: boolean;
  error?: string;
  /**
   * With 'transient': the class of the platform fault the pass's ledger row
   * now waits on (action-service.ts, releaseAction). The row paces itself,
   * so the drain may go on to other work; absent, the drain stops.
   */
  waitingOn?: PlatformFaultReason;
}

/**
 * Legacy fallback budget accounting for deployments with no General
 * mandate seeded: system work with no paying user and no funded job.
 */
async function unattributedSpentTodayMicroUsd(): Promise<number> {
  const [row] = await rawQuery<{ spent: number }>(
    `SELECT COALESCE(SUM(cost_micro_usd), 0)::bigint AS spent
       FROM llm_usage
      WHERE user_id IS NULL AND job_id IS NULL
        AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
  );
  return Number(row?.spent ?? 0);
}

/**
 * Take the next task the ACTION LEDGER says to run, and steward it.
 *
 * The rule is the allocation engine's, uniform for every funder: an
 * action runs exactly when the allocations on its exclusion group cover
 * its expected cost, and among covered siblings the most-backed variant
 * wins. The executor is deliberately a dumb loop over that table
 * (action-service.ts) — no selection logic of its own. When nothing is
 * covered, it invites the General mandate's allocator to place the day's
 * next allocations (marginal value per dollar, best first, within its
 * pace and escrow) and looks again. The run happens at the winning
 * variant's tier, its metered cost is consumed pro rata from the
 * covering allocations, and the run is attributed to the largest funder
 * (which is what stamps the funding disclosure).
 *
 * Deployments without a General mandate seeded (dev, tests) fall back to
 * direct budgeted execution under the config daily budget: best expected
 * value first, standard tier, no allocation bookkeeping.
 *
 * Returns 'empty' when nothing is pending and 'budget' when a budget or
 * the LLM tracker is spent (claims stay pending — not their fault).
 */
export async function processNextStewardTask(
  opts: { model?: string } = {}
): Promise<StewardProcessResult> {
  const config = loadConfig();

  // The process-wide breaker covers unattributed work only, so it is not
  // consulted before a covered action: that run carries its funder, and the
  // breaker exempts it. (Checked here, outside any usage context, it read
  // the unattributed counters and stalled funded work along with them.)
  const mandate = await getGeneralMandate(AT_ANY_LABEL);

  // The ledger's verdict first — the engine's only execution rule. What
  // runs is what some payer commissioned; with a mandate in place, nothing
  // commissioned means the lane rests until someone commissions work.
  const action = await nextRunnableAction(["assess", "reassess"]);
  if (!action && mandate) {
    const pending = await pendingStewardCount();
    return { status: pending > 0 ? "budget" : "empty" };
  }
  if (action) {
    // The pass runs at the label of the ledger row that pays for it, which
    // is the label of the work that opened the row (src/labels.ts). The
    // bookkeeping after the run is inside too, so a follow-up it commissions
    // carries the same label.
    const result = await runAtLabel(action.sensitivity_label, `ledger action ${action.id}`, () =>
      runCoveredAction(action, opts)
    );
    if (result.status === "transient") {
      // Unreadable is read as "not waiting": the drain then stops, as before.
      let waitingOn: PlatformFaultReason | null = null;
      try {
        waitingOn = await actionWaitingOn(action.id);
      } catch {
        waitingOn = null;
      }
      if (waitingOn) return { ...result, waitingOn };
    }
    return result;
  }

  // Fallback mode (no ACTIVE General mandate): direct budgeted runs on the
  // standard tier, best expected value first, attributed to nobody and
  // bounded only by the config owl budget.
  //
  // Opt-in, because "no active General mandate" is not only the fresh-dev
  // case it was written for: a mandate that has been completed or cancelled
  // reaches the same state, and its own review pass can decide that. Off by
  // default, a deployment that loses its mandate rests until someone tops it
  // up or re-seeds, rather than quietly moving its spending off the ledger.
  if (!config.backgroundFallbackLaneEnabled) {
    const pending = await pendingStewardCount();
    return { status: pending > 0 ? "budget" : "empty" };
  }
  // This lane picks a node's own row, which is its slot for work at its own
  // label, and the pass runs at that label. Work asked for at another label
  // waits in steward_slots (steward-lease.ts) and is run when a ledger row
  // at that label is funded; this lane does not drain it.
  // The fallback lane IS unattributed work, so the breaker applies: don't
  // even claim a task if it is already spent this window.
  try {
    checkBudget();
  } catch {
    return { status: "budget" };
  }
  const dailyBudgetOwls = config.backgroundDailyBudgetOwls ?? 0;
  // The pass may spend what is left of the day's background budget.
  let passBudget: PassBudgetInput = null;
  if (dailyBudgetOwls > 0) {
    const spent = await unattributedSpentTodayMicroUsd();
    const budgetMicro = dailyBudgetOwls * (config.owlCostMicroUsd ?? 1_000_000);
    if (spent >= budgetMicro) return { status: "budget" };
    passBudget = { microUsd: budgetMicro - spent, source: "what is left of today's background budget" };
  }
  const rows = await rawQuery<FallbackTaskRow>(
    `UPDATE claims
        SET steward_state = 'running', stewarded_at = now(),
            steward_requeued = false
      WHERE id = (
        SELECT id FROM claims
         WHERE state = 'active'
           AND (steward_state = 'pending'
                OR (steward_state = 'running'
                    AND stewarded_at < now()
                          - make_interval(mins => ${STEWARD_LEASE_STALE_MINUTES})))
         ORDER BY queue_priority DESC, updated_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING id, steward_trigger, steward_attempts,
                queue_priority, sensitivity_label`
  );
  if (rows.length === 0) return { status: "empty" };
  const task = rows[0]!;
  // The run and the bookkeeping after it are inside the pass's label, as a
  // covered action's are inside its row's. The row claimed is the node's
  // own slot, which is for work at the node's own label.
  return runAtLabel(task.sensitivity_label, `claim ${task.id}`, () =>
    runStewardOnClaim(task, {
      model: opts.model ?? config.stewardModel,
      passBudget,
    })
  );
}

/**
 * Execute one covered action from the ledger: claim the action row and
 * its claim, run the Steward at the winning variant's tier, then close
 * the exclusion group (siblings superseded, losing pinned allocations
 * released, metered cost consumed pro rata).
 */
async function runCoveredAction(
  action: RunnableAction,
  opts: { model?: string }
): Promise<StewardProcessResult> {
  const config = loadConfig();
  if (!action.claim_id || !(await claimAction(action.id, action.sensitivity_label))) {
    // Raced by another worker (or a malformed row); the next pass decides.
    return { status: "empty" };
  }

  // Claim the node's slot for this label, guarding against a concurrent
  // express-lane run. It is the node's own row where the pass is at the
  // node's label, and this label's row in steward_slots otherwise
  // (steward-lease.ts), so a pass at one label never waits on another's.
  const slot = await stewardSlot(action.claim_id, { ensure: true });
  const rows = await rawQuery<StewardTaskRow>(
    `UPDATE ${slot.rel}
        SET steward_state = 'running', stewarded_at = now(),
            steward_requeued = false
      WHERE ${slot.is("$1")} AND ${slot.active()}
        AND (steward_state = 'pending'
             OR (steward_state = 'running'
                 AND stewarded_at < now()
                       - make_interval(mins => ${STEWARD_LEASE_STALE_MINUTES})))
      RETURNING ${slot.key} AS id, steward_trigger, steward_attempts`,
    [action.claim_id]
  );
  if (rows.length === 0) {
    const [claim] = await rawQuery<{ steward_state: string }>(
      `SELECT steward_state FROM ${slot.rel} WHERE ${slot.is("$1")} AND ${slot.active()}`,
      [action.claim_id]
    );
    if (
      claim &&
      (claim.steward_state === "pending" || claim.steward_state === "running")
    ) {
      // Mid-run on the express lane: the action simply waits its turn.
      await releaseAction(action.id);
    } else {
      // The claim left the candidate set (parked, archived, assessed
      // elsewhere): retire the whole group, and its commissions go back to
      // whoever paid (#1045). A commission buys a run; if the node revives,
      // its next pass is commissioned afresh, by whoever then judges it
      // worth paying for. (They used to stay on the group for that next
      // pass, held against their payer with no way to see or end it.)
      const { cancelActions } = await import("../services/action-settlement.js");
      await cancelActions({
        group: action.exclusion_group,
        reason: "the node left the Steward's queue (parked, archived, or assessed on another lane) before its pass ran",
        includeRunning: true,
      });
    }
    return { status: "empty" };
  }

  // The winning variant picks the tier; an explicit override (corpus
  // harness) wins.
  const model =
    opts.model ??
    (action.variant === "strong" && config.stewardStrongModel
      ? config.stewardStrongModel
      : config.stewardModel);

  // Attribution: the largest funder — a mandate's budget job (which also
  // stamps the funding disclosure) or a person.
  const usageCtx = await largestActionFunder(action.id).catch(() => ({}));
  // The pass spends what the allocations covering its action hold.
  const passBudget = {
    microUsd: actionBudgetMicroUsd(action),
    source: action.commissioned ? "a commission" : "the allocations funding this pass",
    funding: { actionId: action.id },
  };
  return runStewardOnClaim(rows[0]!, { model, usageCtx, action, passBudget, slot });
}

/**
 * The shared execution core: run the Steward on one claimed claim row,
 * with the #97 failure classification (transient failures requeue without
 * counting an attempt; genuine errors park the claim after the cap).
 */
async function runStewardOnClaim(
  task: StewardTaskRow,
  input: {
    model: string;
    usageCtx?: { jobId?: string; userId?: string };
    action?: RunnableAction;
    passBudget?: PassBudgetInput;
    /** The slot the caller claimed; the node's own row where it is left out. */
    slot?: StewardSlot;
  }
): Promise<StewardProcessResult> {
  const trigger = task.steward_trigger ?? "structure_and_assess";
  const attempts = task.steward_attempts ?? 0;
  const action = input.action;
  const slot = input.slot ?? (await stewardSlot(task.id));

  try {
    const { value: outcome, billedMicroUsd } = await withStewardLease(
      { claimId: task.id, slot, ...(action ? { actionId: action.id } : {}) },
      () =>
        runWithUsageContext(input.usageCtx ?? {}, () =>
          withPassBudget(input.passBudget ?? null, () =>
            runClaimSteward({
              trigger,
              claimId: task.id,
              // The messages are the node's inbox, which the run reads itself.
              context: "",
              model: input.model,
              tier: action?.variant === "strong" ? "strong" : "standard",
            })
          )
        )
    );
    // Close the ledger group: winner done, siblings superseded, losing
    // pinned allocations released, metered cost consumed pro rata — each
    // funder pays their share, never another's.
    // What the pass concluded goes on the row with what it spent (#1027);
    // a pass that ended without a conclusion is reported to its payer, not
    // retried: paying for it again is theirs to decide.
    if (action) {
      await completeAction(action.id, billedMicroUsd, {
        meteredJobId: input.usageCtx?.jobId ?? null,
        outcome,
      }).catch((err) =>
        console.error(
          `[steward] completeAction failed for ${action.id} (allocation ` +
            `consumption missed; reconciliation needed): ${
              err instanceof Error ? err.message : err
            }`
        )
      );
    }
    if (action && outcome.kind === "unconcluded") {
      await reportUnconcludedPass(action.id, task.id, outcome).catch((err) =>
        console.warn(`[steward] reporting ${action.id}'s outcome failed: ${err instanceof Error ? err.message : err}`)
      );
    }
    // A follow-up granted to this run's petitions is commissioned now that
    // the run has ended (petition-service.ts). Best-effort: the scheduler's
    // sweep picks up any this misses.
    if (action) {
      await commissionFollowUps(action.id).catch((err) =>
        console.warn(`[steward] follow-ups for ${action.id} failed: ${err instanceof Error ? err.message : err}`)
      );
    }
    // Success clears the error state AND the attempt counter, so a claim that
    // failed transiently before is treated fresh next time. A message that
    // arrived mid-run (#182) turns the release into 'pending' rather than
    // 'done' (#482) — the message would otherwise be silently lost.
    await rawQuery(
      `UPDATE ${slot.rel}
          SET ${stewardReleaseSet("'done'")},
              ${STEWARD_SUCCESS_CLEAR_SET}
        WHERE ${slot.is("$1")}`,
      [task.id]
    );
    return { status: "processed", claimId: task.id, trigger, ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Unreadable is read as the node's own failure, as before.
    const faultSince = await requestFaultSince(err, task.id).catch(() => null);
    // Whatever the failure, the action returns to open: coverage is
    // unspent, and the next pass (or the recovery sweep) decides again.
    if (action) {
      await releaseAction(
        action.id,
        faultSince ? new PlatformFaultStop("request_fault", "the Steward's pass") : err
      ).catch(() => {});
    }

    // Budget tracker (internal circuit breaker) or a transient API/infra failure
    // (billing/credit outage, 429, 5xx, network) — NOT the claim's fault. Return
    // it to the queue for the next window without counting an attempt (#97). We
    // stamp updated_at so the requeued claim sorts behind its importance peers
    // rather than being re-picked immediately.
    if (err instanceof LlmBudgetExceededError) {
      await rawQuery(
        `UPDATE ${slot.rel}
            SET steward_state = 'pending', steward_requeued = false,
                updated_at = now()
          WHERE ${slot.is("$1")}`,
        [task.id]
      );
      return { status: "budget", claimId: task.id };
    }
    if (faultSince || isTransientApiError(err)) {
      await rawQuery(
        `UPDATE ${slot.rel}
            SET steward_state = 'pending', steward_requeued = false,
                updated_at = now()
          WHERE ${slot.is("$1")}`,
        [task.id]
      );
      console.warn(
        `[steward] ${faultSince ? "platform request fault" : "transient failure"} on claim ${task.id}; requeued (not counted): ${msg}`
      );
      if (faultSince) await noteRequestFault(err, faultSince, "the Steward's lane");
      // A pass with no ledger row (the fallback lane) has no row to record
      // the fault from; a no-op for any failure that is not a deployment fault.
      else if (!action) await noteDeploymentFault(err, { surface: "the Steward's fallback lane" });
      return { status: "transient", claimId: task.id, trigger, ok: false, error: msg };
    }

    // Genuine logic error. Count the attempt; requeue for a retry until the cap,
    // then park as 'error' so the drain stops spinning on a poison claim. A
    // model refusal parks on the first (parksAtOnce says why). The public
    // class of the error is stored beside its raw text (#846).
    const nextAttempts = attempts + 1;
    const reason = classifyStewardFailure(err);
    if (nextAttempts >= MAX_STEWARD_ATTEMPTS || parksAtOnce(err)) {
      // Same mid-run rule as the success path: a message that arrived during
      // this run survives the park. The attempt counter is still recorded, so
      // a genuinely poisoned claim converges to 'error' anyway after its
      // retriggered runs also fail.
      await rawQuery(
        `UPDATE ${slot.rel}
            SET ${stewardReleaseSet("'error'")},
                steward_error = $2, steward_attempts = $3,
                steward_error_reason = $4
          WHERE ${slot.is("$1")}`,
        [task.id, msg, nextAttempts, reason]
      );
      // A parked claim is out of the candidate set; retire its group so
      // the executor stops re-picking a covered-but-poisoned action.
      // Its commissions go back to whoever paid (#1045).
      if (action) {
        const { cancelActions } = await import("../services/action-settlement.js");
        await cancelActions({
          group: action.exclusion_group,
          reason: `the Steward parked the node after ${nextAttempts} failed attempt(s), because of ${STEWARD_ERROR_REASON_LABELS[reason]}`,
          includeRunning: true,
          ranId: action.id,
        }).catch((err) =>
          console.error(`[steward] settling ${action.exclusion_group} failed: ${err instanceof Error ? err.message : err}`)
        );
      }
      console.error(
        `[steward] claim ${task.id} parked as error (${reason}) after ${nextAttempts} attempt(s): ${msg}`
      );
      // A park retires funded rows unrun, so it is surfaced to maintainers
      // rather than left for whoever next reads queue health (#834).
      await reportStewardPark(task.id, "steward-pipeline");
    } else {
      await rawQuery(
        `UPDATE ${slot.rel}
            SET steward_state = 'pending', steward_requeued = false,
                steward_error = $2, steward_attempts = $3,
                steward_error_reason = $4, updated_at = now()
          WHERE ${slot.is("$1")}`,
        [task.id, msg, nextAttempts, reason]
      );
      console.warn(
        `[steward] claim ${task.id} failed (attempt ${nextAttempts}/${MAX_STEWARD_ATTEMPTS}); requeued: ${msg}`
      );
    }
    return { status: "processed", claimId: task.id, trigger, ok: false, error: msg };
  }
}

/**
 * Drain the queue until empty, budget-exhausted, or `maxTasks` processed.
 * `maxTasks` defaults to STEWARD_MAX_RUNS (0 = unlimited); the real governor in
 * production is the token budget, with maxTasks mainly a test/dev cost knob.
 */
export async function drainStewardQueue(
  opts: {
    maxTasks?: number;
    model?: string;
    onResult?: (r: StewardProcessResult) => void;
  } = {}
): Promise<{ processed: number; budgetHit: boolean }> {
  const { stewardMaxRuns } = loadConfig();
  const cap =
    opts.maxTasks ?? (stewardMaxRuns > 0 ? stewardMaxRuns : Number.POSITIVE_INFINITY);

  let processed = 0;
  let consecutiveTransient = 0;
  while (processed < cap) {
    const r = await processNextStewardTask({ model: opts.model });
    opts.onResult?.(r);
    if (r.status === "empty") return { processed, budgetHit: false };
    if (r.status === "budget") return { processed, budgetHit: true };
    if (r.status === "transient" && isDeploymentFaultReason(r.waitingOn)) {
      // The row waits on a deployment fault and paces itself, with the
      // funded rows of its kind and tier: go on to whatever else is covered.
      continue;
    }
    if (r.status === "transient") {
      // The API itself is failing (e.g. a credit outage). After a short run of
      // consecutive transient failures, stop the drain rather than churn through
      // every pending claim re-parking it — the next window will pick them up.
      if (++consecutiveTransient >= TRANSIENT_CIRCUIT_BREAK) {
        console.error(
          `[steward] ${consecutiveTransient} consecutive transient failures — ` +
            `API appears unavailable; stopping drain (claims remain pending).`
        );
        return { processed, budgetHit: true };
      }
      continue; // don't count a transient failure toward the maxTasks cap
    }
    consecutiveTransient = 0;
    processed++;
  }
  return { processed, budgetHit: false };
}

/** How many claims are waiting to be stewarded (the live queue depth). */
export async function pendingStewardCount(): Promise<number> {
  const [row] = await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM claims
      WHERE state = 'active' AND steward_state = 'pending'`
  );
  return row?.n ?? 0;
}

export interface StewardQueueHealth {
  pending: number;
  running: number;
  done: number;
  error: number;
  /** Low-importance subclaims held out of the drain (#98 brake), not a failure. */
  deferred: number;
}

/**
 * Snapshot of the Steward queue by state — operational visibility so a silent
 * pile-up of `error` claims (the #97 failure mode: 81/142 parked with nothing
 * surfacing it) is observable. Call it from a worker/health endpoint.
 */
export async function stewardQueueHealth(): Promise<StewardQueueHealth> {
  const rows = await rawQuery<{ steward_state: string; n: number }>(
    `SELECT steward_state, count(*)::int AS n FROM claims
      WHERE state = 'active' GROUP BY steward_state`
  );
  const health: StewardQueueHealth = {
    pending: 0,
    running: 0,
    done: 0,
    error: 0,
    deferred: 0,
  };
  for (const row of rows) {
    if (row.steward_state in health) {
      health[row.steward_state as keyof StewardQueueHealth] = row.n;
    }
  }
  return health;
}
