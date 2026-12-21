/**
 * Direct invocation of the Claim Steward for the money triggers
 * (docs/mathematics.md §6.4).
 *
 * The ordinary path enqueues the Steward into the claim's single pending slot,
 * where triggers coalesce and an existing trigger wins over a new one. A
 * fidelity judgment on a prize claim, a formalization review, or the
 * verdict on a solver attempt must not run as a reassessment on the standard
 * tier because a reassessment happened to be pending. So the six money
 * triggers never pass through the queue: the worker that owns the event
 * calls this function, which runs the Steward now, on the strong tier, under
 * the funding job's usage context, and returns what it cost.
 *
 * Production refuses to run a money trigger without STEWARD_STRONG_MODEL,
 * loudly, because the alternative is a prize decided by the cheap tier.
 *
 * The Steward's toolset on these triggers comes from the claim's recorded
 * domains (§3.4): a claim with no `mathematics` tag runs without
 * `decide_prize_claim`, `publish_formalization`, or `get_proof_attempt`, and
 * a money run that cannot reach its own tool is a wasted strong-model run
 * that decides nothing. So the invocation resolves the claim's skills first
 * and refuses, loudly, when the trigger's required tools are not among the
 * active skill tools; the callers already catch and record the refusal.
 */
import type { PassOutcome } from "../llm/agents/pass-outcome.js";
import { loadConfig } from "../config.js";
import { runClaimSteward } from "../llm/agents/claim-steward.js";
import { skillsForClaim } from "../llm/agents/skill-selection.js";
import { getActiveSkillToolDefinitions } from "../llm/tools/skill-tools.js";
import { runWithUsageContext, withPassBudget } from "../llm/usage-context.js";
import { getJobRemainingMicroUsd } from "../services/budget-job-service.js";
import {
  acquireStewardLock,
  releaseStewardLock,
  withStewardLease,
} from "../services/steward-lease.js";

export const MONEY_TRIGGERS = [
  "formalize",
  "formalization_review",
  "prize_claim",
  "prize_claim_voided",
  "prize_window_closed",
  "attempt_completed",
] as const;

export type MoneyTrigger = (typeof MONEY_TRIGGERS)[number];

export function isMoneyTrigger(trigger: string): trigger is MoneyTrigger {
  return (MONEY_TRIGGERS as readonly string[]).includes(trigger);
}

/**
 * The skill tools each money trigger cannot do without: the writing tool
 * the trigger exists to reach, and the reading tool it needs to reach it.
 */
export const REQUIRED_TOOLS_BY_TRIGGER: Record<MoneyTrigger, readonly string[]> = {
  formalize: ["publish_formalization"],
  formalization_review: ["publish_formalization"],
  prize_claim: ["get_prize_claim", "decide_prize_claim"],
  prize_claim_voided: ["get_prize_claim"],
  prize_window_closed: ["get_prize_claim"],
  attempt_completed: ["get_proof_attempt"],
};

export interface DirectStewardInput {
  trigger: MoneyTrigger;
  claimId: string;
  /** Short: the id of the record to fetch and one line; the Steward fetches the rest with its tools. */
  context: string;
  /** The funding job (the mandate's budget job or the prize-review reserve). */
  jobId?: string;
  userId?: string;
  /** Test and harness override; production ignores it unless it is the strong model. */
  model?: string;
  /**
   * The pass's budget when the caller knows it better than the funding
   * job does (an action's own allocations); defaults to the job's
   * remaining budget.
   */
  passBudget?: { microUsd: number; source: string };
}

export interface DirectStewardResult {
  model: string;
  billedMicroUsd: number;
  /** What the pass concluded (llm/agents/pass-outcome.ts, #1027). */
  outcome: PassOutcome;
}

/** The model a money trigger runs on, or a thrown error in production. */
export function moneyTriggerModel(trigger: MoneyTrigger, override?: string): string {
  const config = loadConfig();
  if (config.stewardStrongModel) return override ?? config.stewardStrongModel;
  if (config.env === "production") {
    throw new Error(
      `STEWARD_STRONG_MODEL is not set; the ${trigger} trigger is a money decision and ` +
        "does not run on the standard tier in production (docs/mathematics.md §6.4)"
    );
  }
  return override ?? config.stewardModel;
}

/**
 * The skills the claim's recorded domains point to, the tools those skills
 * declare for the Steward, and the trigger's required tools none of them
 * declares. The Steward is offered every skill's tools on every run, so
 * this is not a question of what the run can call; it is whether the claim
 * is the kind of claim the trigger is for. A formal statement, a proof
 * attempt or a prize decision on a claim no mathematics skill covers is a
 * planning mistake that would spend two strong passes on nothing.
 */
export async function missingTriggerTools(
  trigger: MoneyTrigger,
  claimId: string
): Promise<{ skills: string[]; active: string[]; missing: string[] }> {
  const skills = await skillsForClaim(claimId);
  // What the skills declare, whether or not a feature being off withholds
  // it from the run: this asks what kind of claim it is.
  const active = getActiveSkillToolDefinitions(skills, "claim-steward", { declared: true }).map(
    (t) => t.name
  );
  const missing = REQUIRED_TOOLS_BY_TRIGGER[trigger].filter((name) => !active.includes(name));
  return { skills: skills.map((s) => s.name), active, missing };
}

/**
 * Refuse a money trigger on a claim whose recorded domains point to no
 * skill that declares the trigger's tools. The error names the claim, the
 * trigger, the skills the domains point to, and the remedy.
 */
export async function assertTriggerToolsActive(trigger: MoneyTrigger, claimId: string): Promise<void> {
  const { skills, missing } = await missingTriggerTools(trigger, claimId);
  if (missing.length === 0) return;
  const message =
    `refusing the ${trigger} trigger on claim ${claimId}: its recorded domains point to ` +
    `${skills.length > 0 ? `the skill(s) ${skills.join(", ")}` : "no skill"}, none of which declares ` +
    `${missing.join(", ")} for the Steward, so the claim is not one this trigger is for. Tag the ` +
    "claim with the domain whose skill declares the tool (set_claim_domains) if it is " +
    "(docs/mathematics.md §3.4, §6.4)";
  console.error(`[steward-direct] ${message}`);
  throw new Error(message);
}

/**
 * Run the Steward on one claim for one money trigger, now, on the strong
 * tier, metered against the funding job. Never goes through enqueueSteward,
 * but takes the claim's lock like every lane (#482): if another Steward is
 * mid-run on the claim this waits for it, and throws a retryable
 * StewardBusyError if it does not come free.
 */
export async function invokeStewardDirect(input: DirectStewardInput): Promise<DirectStewardResult> {
  if (!isMoneyTrigger(input.trigger)) {
    throw new Error(`${String(input.trigger)} is not a money trigger; use enqueueSteward`);
  }
  const model = moneyTriggerModel(input.trigger, input.model);
  await assertTriggerToolsActive(input.trigger, input.claimId);
  // The pass spends from what its caller set, else from the funding job's
  // remaining budget.
  const passBudget =
    input.passBudget ??
    (input.jobId
      ? { microUsd: await getJobRemainingMicroUsd(input.jobId), source: "the remaining budget of the job funding this run" }
      : null);
  const restore = await acquireStewardLock(input.claimId);
  try {
    const { value: outcome, billedMicroUsd } = await withStewardLease({ claimId: input.claimId }, () =>
      runWithUsageContext(
        {
          ...(input.jobId ? { jobId: input.jobId } : {}),
          ...(input.userId ? { userId: input.userId } : {}),
          claimId: input.claimId,
        },
        () =>
          withPassBudget(passBudget, () =>
            runClaimSteward({
              trigger: input.trigger,
              claimId: input.claimId,
              context: input.context,
              model,
              tier: "strong",
            })
          )
      )
    );
    return { model, billedMicroUsd, outcome };
  } finally {
    // A money run does not consume the queue slot: the claim goes back as
    // found (or to 'pending' if a message arrived meanwhile). A failed
    // release must not mask the run's own outcome; the lease runs out in 15
    // minutes and the claim is reclaimable then.
    await releaseStewardLock(input.claimId, restore).catch((err) =>
      console.error(
        `[steward-direct] releasing claim ${input.claimId} failed: ${
          err instanceof Error ? err.message : err
        }`
      )
    );
  }
}
