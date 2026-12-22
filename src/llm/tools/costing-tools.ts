/**
 * The Costing skill's tool (skills/costing): cost_sheet, the price list an
 * agent prices work from before anyone pays for it.
 *
 * It keeps three things apart, in USD (one owl each):
 *
 *   - prices, which are facts: each model's list rates per million tokens,
 *     cached and uncached, how many tokens each agent's opening call
 *     carries, and the paid tools' charges;
 *   - budgets, which are stated: what a run of each kind is funded at when
 *     whoever commissions it names no figure (the allocation policy's
 *     est_* keys, cost-estimate-service.ts);
 *   - spend, which is history: what finished runs of each kind were
 *     metered at, and how many of them ended at their budget. A run stops
 *     inside its budget, so spend says what runs were allowed, and only
 *     the runs that ended with room to spare say what the work took.
 *
 * Read-only: it prices steps and never judges what work is worth.
 */
import { rawQuery } from "../../db/client.js";
import { loadConfig } from "../../config.js";
import {
  estimateConsistencyNodeCostMicroUsd,
  estimateLedgerKindCostMicroUsd,
  stewardTierCostEstimates,
} from "../../services/cost-estimate-service.js";
import { CONSISTENCY_SWEEP_MIN_NODES, consistencySweepPrice } from "../../services/action-service.js";
import { capMicroUsd } from "../../services/owl.js";
import { getEffectiveAllocationPolicy } from "../../services/allocation-policy-service.js";
import { reviewCostEstimateMicroUsd } from "../../services/contribution-service.js";
import { hasExplicitRates, ratesForModel } from "../pricing.js";
import { modelForTier, RESEARCH_MODEL_TIERS } from "../../services/research-run-service.js";
import { elicitConfigured } from "./elicit-tools.js";
import { providerClearedHere } from "../provider-clearance.js";
import type { SkillToolExecutor } from "./skill-tools.js";

/** How far back the research figures look. */
const WINDOW_DAYS = 30;
/**
 * A run that spent this share of its budget or more is counted as having
 * ended at it: the last call a run makes before it must stop rarely lands
 * on the ceiling exactly.
 */
const AT_BUDGET_SHARE = 0.9;

const usd = (micro: number | string | null | undefined): number | null =>
  micro == null ? null : Math.round(Number(micro) / 10_000) / 100;

/** What each kind of ledger work is, in a funder's words. */
const LEDGER_KINDS: Record<string, string> = {
  assess: "a Steward pass on a node with no assessment yet (assess and deepen items)",
  reassess: "a fresh Steward pass on an assessed node",
  ingest: "extracting and matching one source; the claims it brings in are assessed separately",
  formalize: "drafting and reviewing a Lean statement of a mathematical claim",
  attempt_proof: "one proof attempt on a published statement",
  curate: "a Curator run reconciling the structure around one node",
  audit: "one Audit Agent run",
  request: "a request taken up: the scope variant quotes it, the full variant costs its budget",
  research: "a Researcher run an agent commissioned from its own budget (commission, kind research); the research figures below give its cost by tier",
  lookout_run: "one run of a standing lookout",
  correspondent_run: "one run of a Correspondent: reading what changed in its scope and writing one update",
  mandate_review: "one review pass by a mandate's Grantmaker",
  grant_planning: "a Grantmaker's planning pass on a new mandate",
  prize_review: "a review of a prize claim",
  consistency_sweep:
    "a Consistency Checker sweep over one partition (a topic tag, or the residual bucket), " +
    "reading its assessments against each other and raising flags; priced by the partition's " +
    "assessed nodes, from a floor up to a ceiling (sweep plan items)",
};

/** What a row of this kind is funded at when its commissioner names no budget, where a figure is stated. */
async function ledgerBudgetMicroUsd(kind: string, variant: string): Promise<number | null> {
  const owl = loadConfig().owlCostMicroUsd ?? 1_000_000;
  const policy = await getEffectiveAllocationPolicy();
  switch (kind) {
    case "assess":
    case "reassess": {
      const tiers = await stewardTierCostEstimates();
      return variant === "strong" ? tiers.strongMicroUsd : tiers.standardMicroUsd;
    }
    case "ingest":
      return estimateLedgerKindCostMicroUsd("ingest");
    case "formalize":
      return Math.round(policy.est_formalize_cost_owls * owl);
    case "attempt_proof":
      return Math.round(
        (variant === "max" ? policy.est_attempt_max_cost_owls : policy.est_attempt_standard_cost_owls) * owl
      );
    case "prize_review":
      return Math.round(policy.est_prize_review_cost_owls * owl);
    case "curate":
    case "audit":
      return estimateLedgerKindCostMicroUsd(kind);
    case "request":
      return variant === "scope" ? estimateLedgerKindCostMicroUsd("request_scope") : null;
    case "correspondent_run":
      // What openDueAgentRuns (action-service.ts) prices each run's row at.
      return capMicroUsd("correspondent_run");
    case "consistency_sweep":
      // A sweep of the smallest partition: the floor, not a typical price.
      return (await sweepPricing(variant === "strong" ? "strong" : "standard")).floorMicroUsd;
    default:
      return null;
  }
}

/**
 * How a sweep of `variant` is priced (#756): per assessed node, counting at
 * least CONSISTENCY_SWEEP_MIN_NODES, up to the variant's ceiling. A sweep's
 * price is its partition's size, so its line carries the rule, not one
 * figure: past sweeps of other partitions say little about this one.
 */
async function sweepPricing(variant: "standard" | "strong"): Promise<{
  perNodeMicroUsd: number;
  basis: string;
  floorMicroUsd: number;
  capMicroUsd: number;
}> {
  const perNode = await estimateConsistencyNodeCostMicroUsd(variant);
  const floor = consistencySweepPrice(variant, 0, perNode);
  return {
    perNodeMicroUsd: perNode.microUsd,
    basis: perNode.basis,
    floorMicroUsd: floor.microUsd,
    capMicroUsd: floor.capMicroUsd,
  };
}

/** What finished runs spent: history, never a budget. */
function spendFields(
  r: { runs: number; at_budget: number; p50: string | null; p80: string | null } | undefined
): Record<string, unknown> {
  return {
    runs_last_30_days: r?.runs ?? 0,
    runs_ended_at_budget: r?.at_budget ?? 0,
    median_spend_usd: usd(r?.p50),
    p80_spend_usd: usd(r?.p80),
  };
}

/**
 * One model's list rates, in USD per million tokens. Null for a model the
 * rate table does not hold (its provider reports each call's cost).
 */
function modelPrice(use: string, model: string | undefined): Record<string, unknown> | null {
  if (!model) return null;
  if (!hasExplicitRates(model)) return { use, model, note: "Priced by its provider call by call; no list rate is held." };
  const r = ratesForModel(model);
  const round = (x: number) => Math.round(x * 10_000) / 10_000;
  return {
    use,
    model,
    input_usd_per_mtok: round(r.inputPerMtok),
    output_usd_per_mtok: round(r.outputPerMtok),
    cache_read_usd_per_mtok: round(r.inputPerMtok * (r.cacheReadMultiplier ?? 0.1)),
    cache_write_usd_per_mtok: round(r.inputPerMtok * (r.cacheWriteMultiplier ?? 1.25)),
    ...(r.longPrompt
      ? {
          long_prompt: {
            over_tokens: r.longPrompt.overTokens,
            input_usd_per_mtok: round(r.longPrompt.inputPerMtok),
            output_usd_per_mtok: round(r.longPrompt.outputPerMtok),
          },
        }
      : {}),
  };
}

/**
 * How many prompt tokens each agent's opening call carried, by agent and
 * model: the median over recent runs of the first call's input, cached or
 * not. This is the size of what an agent reads before it does anything
 * (the constitution, its prompt, its tools, its briefing), which no budget
 * shortens.
 */
async function openingPromptTokens(): Promise<Record<string, unknown>[]> {
  const rows = await rawQuery<{ agent: string; model: string; runs: number; tokens: string | null }>(
    `SELECT agent, model, COUNT(*)::int AS runs,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY prompt_tokens)::bigint AS tokens
       FROM (SELECT DISTINCT ON (run_id) agent, model,
                    input_tokens + cache_read_tokens + cache_creation_tokens AS prompt_tokens
               FROM llm_usage
              WHERE run_id IS NOT NULL
                AND created_at > now() - make_interval(days => $1)
                AND input_tokens + cache_read_tokens + cache_creation_tokens > 0
              ORDER BY run_id, created_at) first_calls
      GROUP BY agent, model
      ORDER BY agent, model`,
    [WINDOW_DAYS]
  ).catch(() => []);
  return rows.map((r) => ({
    agent: r.agent,
    model: r.model,
    runs_last_30_days: r.runs,
    opening_prompt_tokens: r.tokens == null ? null : Number(r.tokens),
  }));
}

/** Every kind of work on the action ledger: its stated budget and what its finished rows spent. */
async function ledgerLines(): Promise<Record<string, unknown>[]> {
  const rows = await rawQuery<{
    kind: string; variant: string; runs: number; at_budget: number; p50: string | null; p80: string | null;
  }>(
    `SELECT kind, variant, COUNT(*)::int AS runs,
            COUNT(*) FILTER (WHERE cost_est_micro_usd > 0
                               AND metered_cost_micro_usd >= $2::numeric * cost_est_micro_usd)::int AS at_budget,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY metered_cost_micro_usd)::bigint AS p50,
            percentile_cont(0.8) WITHIN GROUP (ORDER BY metered_cost_micro_usd)::bigint AS p80
       FROM actions
      WHERE status = 'done' AND metered_cost_micro_usd > 0
        AND updated_at > now() - make_interval(days => $1)
      GROUP BY kind, variant`,
    [WINDOW_DAYS, AT_BUDGET_SHARE]
  );
  const seen = new Map(rows.map((r) => [`${r.kind}:${r.variant}`, r]));
  // Every kind a mandate can fund appears, run or not, so a thin line says so.
  const wanted: Array<[string, string]> = [
    ["assess", "standard"], ["assess", "strong"],
    ["reassess", "standard"], ["reassess", "strong"],
    ["ingest", "standard"], ["formalize", "standard"],
    ["attempt_proof", "standard"], ["attempt_proof", "max"],
    ["curate", "standard"], ["audit", "standard"], ["request", "scope"],
    ["lookout_run", "standard"], ["correspondent_run", "standard"], ["mandate_review", "standard"], ["grant_planning", "standard"],
    ["consistency_sweep", "standard"], ["consistency_sweep", "strong"],
  ];
  for (const r of rows) {
    if (!wanted.some(([k, v]) => k === r.kind && v === r.variant)) wanted.push([r.kind, r.variant]);
  }
  const lines: Record<string, unknown>[] = [];
  for (const [kind, variant] of wanted) {
    const r = seen.get(`${kind}:${variant}`);
    if (kind === "consistency_sweep") {
      // Priced by size, so the line is the rule (#831): what one node costs,
      // the floor every partition pays, and the ceiling.
      const p = await sweepPricing(variant === "strong" ? "strong" : "standard").catch(() => null);
      lines.push({
        kind,
        variant,
        what: LEDGER_KINDS[kind],
        ...spendFields(r),
        budget_usd: null,
        ceiling_usd: p ? usd(p.capMicroUsd) : null,
        ...(p
          ? {
              per_assessed_node_usd: Math.round(p.perNodeMicroUsd / 100) / 10_000,
              per_node_basis: p.basis,
              floor_usd: usd(p.floorMicroUsd),
              note:
                `One sweep's budget is per_assessed_node_usd times the partition's assessed nodes ` +
                `(at least ${CONSISTENCY_SWEEP_MIN_NODES}), up to ceiling_usd; what it does not ` +
                `spend settles back. A partition's open row carries its exact price.`,
            }
          : {}),
      });
      continue;
    }
    const budget = await ledgerBudgetMicroUsd(kind, variant).catch(() => null);
    lines.push({
      kind,
      variant,
      what: LEDGER_KINDS[kind] ?? kind,
      ...spendFields(r),
      budget_usd: usd(budget),
      ...(budget == null ? { note: "No budget is stated for this kind: price it from the steps." } : {}),
    });
  }
  return lines;
}

export const executeCostSheet: SkillToolExecutor = async () => {
  const config = loadConfig();
  const runs = await rawQuery<{
    model_tier: string; runs: number; at_budget: number; p50: string | null; p80: string | null; max: string | null;
  }>(
    `SELECT model_tier, COUNT(*)::int AS runs,
            COUNT(*) FILTER (WHERE spent_micro_usd >= $2::numeric * ceiling_micro_usd)::int AS at_budget,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY spent_micro_usd)::bigint AS p50,
            percentile_cont(0.8) WITHIN GROUP (ORDER BY spent_micro_usd)::bigint AS p80,
            MAX(spent_micro_usd)::bigint AS max
       FROM research_runs
      WHERE finished_at > now() - make_interval(days => $1)
        AND spent_micro_usd > 0
      GROUP BY model_tier`,
    [WINDOW_DAYS, AT_BUDGET_SHARE]
  );
  const byTier = new Map(runs.map((r) => [r.model_tier, r]));
  const research = RESEARCH_MODEL_TIERS.map((tier) => {
    const r = byTier.get(tier);
    return {
      tier,
      model: modelForTier(tier),
      ...spendFields(r),
      largest_spend_usd: usd(r?.max),
    };
  });
  const steward = await stewardTierCostEstimates();
  const scope = await estimateLedgerKindCostMicroUsd("request_scope");
  const review = await reviewCostEstimateMicroUsd().catch(() => null);
  const ledger = await ledgerLines();
  const models = [
    modelPrice("Steward pass, standard", config.stewardModel),
    modelPrice("Steward pass, strong", config.stewardStrongModel || undefined),
    ...RESEARCH_MODEL_TIERS.map((tier) => modelPrice(`research run, ${tier}`, modelForTier(tier))),
  ].filter((m): m is Record<string, unknown> => m != null);
  const opening = await openingPromptTokens();
  const paidTools: Record<string, string> = {};
  // Only what a run at this label can be given (src/provider-labels.ts).
  if (elicitConfigured(config) && providerClearedHere("elicit", config)) {
    paidTools.elicit = `about $${config.elicitUsdPerCall} per call`;
  }
  if (config.pangramApiKey && providerClearedHere("pangram", config)) {
    paidTools.pangram =
      `about $${config.pangramAiUsdPerWord} per word for an AI-writing check, ` +
      `$${config.pangramPlagiarismUsdPerWord} per word for a similarity check`;
  }
  return JSON.stringify({
    success: true,
    model_prices: models,
    opening_calls: opening,
    steward_pass_budget: {
      standard_usd: usd(steward.standardMicroUsd),
      strong_usd: usd(steward.strongMicroUsd),
    },
    request_scoping_pass_usd: usd(scope),
    contribution_review_usd: usd(review),
    research_runs: research,
    ledger_work: ledger,
    paid_tools: paidTools,
    note:
      "USD, one owl each. model_prices are list rates per million tokens; a call's prompt is charged " +
      "at the cache_write rate the first time it is sent and at the cache_read rate when the same " +
      "prefix is sent again within minutes, and everything a run has read is sent again on each later " +
      "call. opening_calls gives the prompt tokens an agent's first call carries. budget_usd and " +
      "steward_pass_budget are stated figures: what a run is funded at when its commissioner names " +
      "none. The spend fields are what finished runs were metered at. A run stops inside its budget, " +
      "so the spend of a kind whose runs mostly ended at their budget (runs_ended_at_budget) shows " +
      "what they were allowed, not what the work takes. Paid tools are charged on top, per call or " +
      "per word. What a run does not spend comes back.",
  });
};

export function registerCostingTools(
  register: (name: string, executor: SkillToolExecutor) => void
): void {
  register("cost_sheet", executeCostSheet);
}
