/**
 * What a piece of work is funded at before it runs.
 *
 * Every candidate action needs a figure before it runs: the lane orders
 * work by expected value over expected cost, and the figure is what the
 * action's payer holds and what the run is then held to. Every figure here
 * is a stated one: the governing mandate's allocation policy
 * (`est_*`, allocation-policy-service.ts), whose defaults are the
 * deployment's settings, or a model's list price times a stated count of
 * tokens.
 *
 * None is taken from what past runs spent. A run stops inside its budget,
 * so the spend of runs funded at an estimate cannot exceed the estimate,
 * and an estimate read back from that spend can only fall: each round of
 * runs is funded at a point inside the last round's budgets. What runs
 * spent is history, shown as history (cost_sheet); what work needs is a
 * person's or a Grantmaker's judgment, written into the policy.
 *
 * All figures are BILLED (cost-plus) micro-USD, the same denomination the
 * meter writes and the owl ledger charges, so value/cost ratios and grant
 * quotes line up with what users actually pay.
 */
import { loadConfig } from "../config.js";
import { hasExplicitRates, ratesForModel } from "../llm/pricing.js";
import {
  getEffectiveAllocationPolicy,
  getMandateAllocationPolicy,
} from "./allocation-policy-service.js";

const owlMicroUsd = (): number => loadConfig().owlCostMicroUsd ?? 1_000_000;

/**
 * What one solver attempt at a variant is funded at (§7.2): the funding
 * mandate's `est_attempt_standard_cost_owls` or
 * `est_attempt_max_cost_owls`, in micro-USD.
 */
export async function estimateSolverAttemptCostMicroUsd(input: {
  variant: "standard" | "max";
  grantId?: string | null;
}): Promise<number> {
  const policy = input.grantId
    ? await getMandateAllocationPolicy(input.grantId)
    : await getEffectiveAllocationPolicy();
  const owls =
    input.variant === "max"
      ? policy.est_attempt_max_cost_owls
      : policy.est_attempt_standard_cost_owls;
  return Math.round(owls * owlMicroUsd());
}

/**
 * What one Steward pass on the given model is funded at, in billed
 * micro-USD: the governing policy's `est_steward_run_cost_strong_owls` for
 * the strong model, `est_steward_run_cost_owls` for any other.
 */
export async function estimateStewardRunCostMicroUsd(
  model: string
): Promise<number> {
  const config = loadConfig();
  const policy = await getEffectiveAllocationPolicy();
  const strong =
    !!config.stewardStrongModel && model === config.stewardStrongModel;
  const owls = strong
    ? policy.est_steward_run_cost_strong_owls
    : policy.est_steward_run_cost_owls;
  return Math.round(owls * owlMicroUsd());
}

/**
 * The two tier figures the drain's value/cost ordering needs, computed
 * once per drain pass (not per row).
 */
export async function stewardTierCostEstimates(): Promise<{
  standardMicroUsd: number;
  strongMicroUsd: number;
}> {
  const config = loadConfig();
  const standardMicroUsd = await estimateStewardRunCostMicroUsd(
    config.stewardModel
  );
  const strongMicroUsd = config.stewardStrongModel
    ? await estimateStewardRunCostMicroUsd(config.stewardStrongModel)
    : standardMicroUsd;
  return { standardMicroUsd, strongMicroUsd };
}

/**
 * What one `curate` or `audit` run (#363), a request's scoping pass, a
 * redaction or an ingest (an extraction and the Matcher runs it makes) is
 * funded at, in micro-USD: the governing policy's `est_curate_cost_owls`,
 * `est_audit_cost_owls`, `est_request_scope_cost_owls` or
 * `est_ingest_cost_owls`.
 *
 * An ingest is priced here, not at the source_ingest cap: the cap is the
 * most a person submitting a source is charged, a ceiling, while a ledger
 * row's estimate is what its payer holds while it waits, and a mandate
 * holding the ceiling on every ingest could fund few of them.
 */
export async function estimateLedgerKindCostMicroUsd(
  kind: "curate" | "audit" | "request_scope" | "redact" | "ingest"
): Promise<number> {
  const policy = await getEffectiveAllocationPolicy();
  const owls =
    kind === "curate"
      ? policy.est_curate_cost_owls
      : kind === "audit" || kind === "redact"
        ? // A redaction reads one page against one policy, as an audit reads
          // one decision against the record, so the audit's figure stands
          // for it.
          policy.est_audit_cost_owls
        : kind === "ingest"
          ? policy.est_ingest_cost_owls
          : policy.est_request_scope_cost_owls;
  return Math.round(owls * owlMicroUsd());
}

/**
 * The tokens a consistency sweep is expected to spend per assessed node in
 * its partition (#756): the listing page the node arrives on, its share of
 * the side-by-side comparisons and full reads, and, the larger part, the
 * history every later turn re-reads, counted as uncached input (cache
 * reads are cheaper, so this errs high); and the reasoning written about
 * it. A sweep is one conversation whose turns grow with what it has read,
 * so the per-node figure is an average over a partition of a hundred or
 * so; generous on purpose, since a sweep that runs out before it has read
 * its partition is the failure the price exists to avoid.
 */
export const CONSISTENCY_SWEEP_TOKENS_PER_NODE = { input: 12_000, output: 1_500 } as const;

export interface ConsistencyNodeCost {
  microUsd: number;
  /** Where the figure came from, as the sweep's briefing states it. */
  basis: "model_price" | "policy_prior";
}

/**
 * What reading one assessed node in a sweep of `variant` is funded at, in
 * micro-USD (#756):
 *
 *   1. model_price: the variant's model's list rates (llm/pricing.ts) times
 *      CONSISTENCY_SWEEP_TOKENS_PER_NODE;
 *   2. policy_prior: for a model the rate table cannot price (an OpenRouter
 *      model, whose provider reports each call's cost instead), the
 *      policy's `est_consistency_node_cost_owls`.
 */
export async function estimateConsistencyNodeCostMicroUsd(
  variant: "standard" | "strong"
): Promise<ConsistencyNodeCost> {
  const config = loadConfig();
  const model = variant === "strong" ? config.consistencyStrongModel : config.consistencyModel;
  if (hasExplicitRates(model)) {
    const rates = ratesForModel(model);
    const usd =
      (CONSISTENCY_SWEEP_TOKENS_PER_NODE.input / 1_000_000) * rates.inputPerMtok +
      (CONSISTENCY_SWEEP_TOKENS_PER_NODE.output / 1_000_000) * rates.outputPerMtok;
    return { microUsd: Math.round(usd * 1_000_000), basis: "model_price" };
  }
  const policy = await getEffectiveAllocationPolicy();
  return {
    microUsd: Math.round(policy.est_consistency_node_cost_owls * owlMicroUsd()),
    basis: "policy_prior",
  };
}
