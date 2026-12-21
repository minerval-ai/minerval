import { describe, it, expect, vi } from "vitest";

// What a Steward pass is funded at is a stated figure: the allocation
// policy's, whose default is the deployment's setting. It is never read
// back from what runs spent. A run stops inside its budget, so a figure
// taken from spend could only fall.

const { state } = vi.hoisted(() => ({
  state: {
    queries: 0,
    config: {
      owlCostMicroUsd: 1_000_000,
      stewardModel: "claude-sonnet-5",
      stewardStrongModel: "claude-opus-5-5",
      estStewardRunCostOwls: 3,
      estStewardRunCostStrongOwls: 8,
    },
  },
}));

vi.mock("../../../src/db/client.js", () => ({
  rawQuery: vi.fn(async (q: string) => {
    state.queries += 1;
    // Whatever past runs spent, were the estimator to ask.
    if (/llm_usage|metered_cost_micro_usd|consistency_sweeps/.test(q)) return [{ runs: 500, est_cost: 400_000 }];
    return [];
  }),
}));
vi.mock("../../../src/config.js", () => ({
  loadConfig: () => state.config,
}));
vi.mock("../../../src/services/allocation-policy-service.js", () => ({
  getEffectiveAllocationPolicy: vi.fn(async () => ({
    est_steward_run_cost_owls: state.config.estStewardRunCostOwls,
    est_steward_run_cost_strong_owls: state.config.estStewardRunCostStrongOwls,
    est_curate_cost_owls: 1,
    est_audit_cost_owls: 0.5,
    est_ingest_cost_owls: 2,
    est_request_scope_cost_owls: 2,
  })),
  getMandateAllocationPolicy: vi.fn(),
}));

import {
  estimateLedgerKindCostMicroUsd,
  estimateStewardRunCostMicroUsd,
  stewardTierCostEstimates,
} from "../../../src/services/cost-estimate-service.js";

describe("what work is funded at", () => {
  it("is the policy's stated figure for each Steward tier", async () => {
    expect(await estimateStewardRunCostMicroUsd("standard")).toBe(3_000_000);
    expect(await estimateStewardRunCostMicroUsd("strong")).toBe(8_000_000);
    expect(await stewardTierCostEstimates()).toEqual({ standardMicroUsd: 3_000_000, strongMicroUsd: 8_000_000 });
  });

  it("keeps the two tiers' figures apart when both run one model", async () => {
    const before = state.config.stewardModel;
    state.config.stewardModel = state.config.stewardStrongModel;
    try {
      expect(await stewardTierCostEstimates()).toEqual({ standardMicroUsd: 3_000_000, strongMicroUsd: 8_000_000 });
    } finally {
      state.config.stewardModel = before;
    }
  });

  it("is the policy's stated figure for each kind of ledger work", async () => {
    expect(await estimateLedgerKindCostMicroUsd("curate")).toBe(1_000_000);
    expect(await estimateLedgerKindCostMicroUsd("audit")).toBe(500_000);
    expect(await estimateLedgerKindCostMicroUsd("redact")).toBe(500_000);
    expect(await estimateLedgerKindCostMicroUsd("ingest")).toBe(2_000_000);
    expect(await estimateLedgerKindCostMicroUsd("request_scope")).toBe(2_000_000);
  });

  it("never reads what past runs spent, however many there are and however little they spent", async () => {
    state.queries = 0;
    await stewardTierCostEstimates();
    await estimateLedgerKindCostMicroUsd("ingest");
    expect(state.queries).toBe(0);
  });
});
