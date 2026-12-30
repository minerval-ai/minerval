/**
 * cost_sheet (skills/costing): prices, stated budgets and spend are three
 * things. A ledger line's budget_usd is the stated figure for its kind,
 * however many runs finished and whatever they spent; the spend fields are
 * history, with how many runs ended at their budget.
 */
import { describe, it, expect, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rawQuery: vi.fn(async (sql: string): Promise<unknown[]> => {
    if (sql.includes("FROM actions")) {
      return [
        { kind: "assess", variant: "strong", runs: 12, at_budget: 9, p50: "1500000", p80: "1900000" },
        { kind: "ingest", variant: "standard", runs: 2, at_budget: 0, p50: "300000", p80: "400000" },
      ];
    }
    if (sql.includes("FROM llm_usage")) {
      return [{ agent: "steward", model: "claude-opus-5-5", runs: 40, tokens: "71000" }];
    }
    return [];
  }),
}));

vi.mock("../../../../src/db/client.js", () => ({ rawQuery: mocks.rawQuery }));
vi.mock("../../../../src/config.js", () => ({
  loadConfig: () => ({ owlCostMicroUsd: 1_000_000, stewardModel: "claude-opus-5-5", stewardStrongModel: "", capCorrespondentRunOwls: 5 }),
}));
vi.mock("../../../../src/llm/pricing.js", () => ({
  hasExplicitRates: (m: string) => m === "claude-opus-5-5",
  ratesForModel: () => ({ inputPerMtok: 4, outputPerMtok: 20, cacheReadMultiplier: 0.05, cacheWriteMultiplier: 1.25 }),
}));
vi.mock("../../../../src/services/cost-estimate-service.js", () => ({
  stewardTierCostEstimates: async () => ({ standardMicroUsd: 500_000, strongMicroUsd: 2_000_000 }),
  estimateLedgerKindCostMicroUsd: async (kind: string) => (kind === "request_scope" ? 600_000 : 250_000),
}));
vi.mock("../../../../src/services/allocation-policy-service.js", () => ({
  getEffectiveAllocationPolicy: async () => ({
    est_formalize_cost_owls: 8,
    est_attempt_standard_cost_owls: 60,
    est_attempt_max_cost_owls: 150,
    est_prize_review_cost_owls: 12,
  }),
}));
vi.mock("../../../../src/services/contribution-service.js", () => ({
  reviewCostEstimateMicroUsd: async () => 300_000,
}));
vi.mock("../../../../src/services/research-run-service.js", () => ({
  RESEARCH_MODEL_TIERS: ["cheap"],
  modelForTier: () => "m",
}));
vi.mock("../../../../src/llm/tools/elicit-tools.js", () => ({ elicitConfigured: () => false }));

import { registerCostingTools } from "../../../../src/llm/tools/costing-tools.js";

async function costSheet(): Promise<Record<string, any>> {
  let exec: ((input: Record<string, unknown>, ctx: unknown) => Promise<string>) | null = null;
  registerCostingTools((name, e) => {
    if (name === "cost_sheet") exec = e as typeof exec;
  });
  return JSON.parse(await exec!({}, { role: "grantmaker" }));
}

describe("cost_sheet", () => {
  it("gives each kind of mandate work its stated budget, and what its runs spent as history", async () => {
    const sheet = await costSheet();
    const line = (kind: string, variant: string) =>
      sheet.ledger_work.find((l: any) => l.kind === kind && l.variant === variant);

    // Twelve runs that mostly ended at their budget do not move the budget.
    expect(line("assess", "strong")).toMatchObject({
      budget_usd: 2,
      runs_last_30_days: 12,
      runs_ended_at_budget: 9,
      median_spend_usd: 1.5,
      p80_spend_usd: 1.9,
    });
    expect(line("ingest", "standard")).toMatchObject({ budget_usd: 0.25, runs_last_30_days: 2, median_spend_usd: 0.3 });

    // A kind with no runs yet still appears, at its stated budget.
    expect(line("attempt_proof", "max")).toMatchObject({ runs_last_30_days: 0, budget_usd: 150 });
    expect(line("formalize", "standard")).toMatchObject({ budget_usd: 8 });
    expect(line("request", "scope")).toMatchObject({ budget_usd: 0.6 });
    // A Correspondent's run is funded at its cap, and the line says so.
    expect(line("correspondent_run", "standard")).toMatchObject({ budget_usd: 5 });
    expect(line("correspondent_run", "standard")).not.toHaveProperty("note");
    // No budget is stated for a review pass; the line says to price it from the steps.
    expect(line("mandate_review", "standard")).toMatchObject({ budget_usd: null });
    expect(line("mandate_review", "standard").note).toMatch(/from the steps/);

    expect(sheet.steward_pass_budget).toEqual({ standard_usd: 0.5, strong_usd: 2 });
    expect(sheet.contribution_review_usd).toBe(0.3);
  });

  it("gives the models' list rates per million tokens and the size of each agent's opening call", async () => {
    const sheet = await costSheet();
    expect(sheet.model_prices).toContainEqual({
      use: "Steward pass, standard",
      model: "claude-opus-5-5",
      input_usd_per_mtok: 4,
      output_usd_per_mtok: 20,
      cache_read_usd_per_mtok: 0.2,
      cache_write_usd_per_mtok: 5,
    });
    // A model the rate table does not hold says so, with no made-up rate.
    expect(sheet.model_prices.find((m: any) => m.model === "m")).not.toHaveProperty("input_usd_per_mtok");
    expect(sheet.opening_calls).toEqual([
      { agent: "steward", model: "claude-opus-5-5", runs_last_30_days: 40, opening_prompt_tokens: 71000 },
    ]);
  });
});
