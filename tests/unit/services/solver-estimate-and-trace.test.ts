import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Two things the solver needs (docs/mathematics.md §7.2, §7.4): an attempt
 * is funded at its mandate's stated figure for the variant; and
 * TRACE_ALWAYS_AGENTS forces tracing on for the listed agents even where
 * TRACE_LEVEL would turn it off.
 */
const state = vi.hoisted(() => ({
  queries: [] as Array<{ q: string; params: unknown[] }>,
  row: null as null | { runs: number; est_cost: number | null },
  inserts: [] as unknown[],
  config: {
    env: "production",
    traceLevel: "off" as "off" | "full" | undefined,
    traceAlwaysAgents: ["math_solver"],
    owlCostMicroUsd: 1_000_000,
    stewardModel: "claude-sonnet-5-5",
    stewardStrongModel: "claude-opus-5-5",
  },
}));

vi.mock("../../../src/db/client.js", () => ({
  rawQuery: vi.fn(async (q: string, params: unknown[] = []) => {
    state.queries.push({ q, params });
    return state.row ? [state.row] : [];
  }),
  getDb: () => ({
    insert: () => ({
      values: async (row: unknown) => {
        state.inserts.push(row);
      },
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
  }),
}));
vi.mock("../../../src/config.js", () => ({ loadConfig: () => state.config }));
vi.mock("../../../src/services/allocation-policy-service.js", () => ({
  getEffectiveAllocationPolicy: vi.fn(async () => ({
    est_attempt_standard_cost_owls: 60,
    est_attempt_max_cost_owls: 150,
  })),
  getMandateAllocationPolicy: vi.fn(async () => ({
    est_attempt_standard_cost_owls: 70,
    est_attempt_max_cost_owls: 170,
  })),
}));

import { estimateSolverAttemptCostMicroUsd } from "../../../src/services/cost-estimate-service.js";
import { startAgentRun, traceLevel } from "../../../src/services/trace-service.js";

beforeEach(() => {
  state.queries = [];
  state.row = null;
  state.inserts = [];
  state.config.traceLevel = "off";
  state.config.env = "production";
});

describe("estimateSolverAttemptCostMicroUsd", () => {
  it("is the funding mandate's stated figure for the variant, whatever past attempts spent", async () => {
    state.row = { runs: 7, est_cost: 91_000_000 };
    expect(await estimateSolverAttemptCostMicroUsd({ variant: "max" })).toBe(150_000_000);
    expect(await estimateSolverAttemptCostMicroUsd({ variant: "standard" })).toBe(60_000_000);
    expect(await estimateSolverAttemptCostMicroUsd({ variant: "standard", grantId: "g1" })).toBe(70_000_000);
    expect(state.queries).toHaveLength(0);
  });
});

describe("TRACE_ALWAYS_AGENTS", () => {
  it("forces tracing on for the listed agents, in production and under TRACE_LEVEL=off", () => {
    expect(traceLevel()).toBe("off");
    expect(traceLevel("steward")).toBe("off");
    expect(traceLevel("math_solver")).toBe("full");
    state.config.traceLevel = undefined;
    expect(traceLevel("steward")).toBe("off");
    expect(traceLevel("math_solver")).toBe("full");
  });

  it("opens a run for the solver where another agent gets none", () => {
    expect(startAgentRun("steward", {})).toBeNull();
    const trace = startAgentRun("math_solver", { jobId: "11111111-1111-1111-1111-111111111111" });
    expect(trace).not.toBeNull();
    expect(state.inserts).toHaveLength(1);
    expect(state.inserts[0]).toMatchObject({ agent: "math_solver", jobId: "11111111-1111-1111-1111-111111111111" });
  });
});
