import { describe, it, expect, vi, beforeEach } from "vitest";

// The delegation tools (#298) over a mocked run service and a scripted
// researcher: the brief is validated, the tier resolves to a model, the
// ceiling is paid from the launcher's own budget (a Steward's pass, a
// Grantmaker's mandate) with no count of runs, the daily cap on unfunded
// research and the pause flag refuse a launch, the run row is opened and
// closed around the run, and the report comes back as the tool result.

const mocks = vi.hoisted(() => ({
  rawQuery: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  openResearchRun: vi.fn(),
  closeResearchRun: vi.fn(),
  getResearchRun: vi.fn(),
  checkResearcherBudget: vi.fn(async () => undefined),
  readResearcherPaused: vi.fn(async () => false),
  openExamination: vi.fn(),
  linkResearchRun: vi.fn(async () => undefined),
  grantBudget: 100_000_000,
  grantCommitted: 0,
  config: {
    researcherEnabled: true,
    researcherStrongModel: "claude-opus-5-5",
    researcherStandardModel: "claude-sonnet-5-5",
    researcherCheapModel: "openai/gpt-6-luna",
    researcherRequestMaxWallMinutes: 240,
    researcherMaxTurns: 60,
    owlCostMicroUsd: 1_000_000,
  },
}));

vi.mock("../../../../src/db/client.js", () => ({ rawQuery: mocks.rawQuery, getDb: vi.fn() }));
vi.mock("../../../../src/config.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../src/config.js")>();
  return { ...original, loadConfig: () => ({ ...original.loadConfig(), ...mocks.config }) };
});
vi.mock("../../../../src/services/research-run-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../src/services/research-run-service.js")>();
  return {
    ...original,
    openResearchRun: mocks.openResearchRun,
    closeResearchRun: mocks.closeResearchRun,
    getResearchRun: mocks.getResearchRun,
    checkResearcherBudget: mocks.checkResearcherBudget,
    readResearcherPaused: mocks.readResearcherPaused,
  };
});

vi.mock("../../../../src/services/regrant-service.js", () => ({
  grantCommittedMicroUsd: vi.fn(async () => mocks.grantCommitted),
}));

vi.mock("../../../../src/services/examination-service.js", () => {
  class ExaminationError extends Error {}
  return { ExaminationError, openExamination: mocks.openExamination, linkResearchRun: mocks.linkResearchRun };
});

import { LlmBudgetExceededError } from "../../../../src/llm/errors.js";
import { ExaminationError } from "../../../../src/services/examination-service.js";
import {
  createResearchTools,
  getResearchToolDefinitions,
  readResearchRun,
} from "../../../../src/llm/tools/research-tools.js";
import type { ResearcherInput, ResearcherResult } from "../../../../src/llm/agents/researcher.js";
import { getUsageContext, runWithUsageContext, withPassBudget } from "../../../../src/llm/usage-context.js";

/** Run `fn` as a Steward pass the test lane funds with `microUsd`. */
const funded = async <T>(fn: () => Promise<T>, microUsd = 5_000_000): Promise<T> =>
  (await withPassBudget({ microUsd, source: "the test lane" }, fn)).value;

const CLAIM = "aaaaaaaa-0000-4000-8000-000000000001";
const RUN = "cccccccc-0000-4000-8000-000000000001";
const BRIEF =
  "Trace the 40 percent figure in the report to its origin: which study, which table, what population, and whether the qualifications survived. Start from the report's own citation.";

const okResult = (over: Partial<ResearcherResult> = {}): ResearcherResult => ({
  status: "completed",
  report: { answer: "It traces to one study.", findings: [], sources_consulted: [], provenance_recorded: "none", caveats: "", what_would_change: "", suggested_next_steps: "" },
  turns: 7,
  stopReason: "final_tool",
  servedModels: ["claude-sonnet-5-5"],
  toolNames: ["search_claims", "provenance_get_map", "report"],
  error: null,
  ...over,
});

beforeEach(() => {
  for (const fn of [mocks.openResearchRun, mocks.closeResearchRun, mocks.getResearchRun]) fn.mockReset();
  mocks.checkResearcherBudget.mockReset().mockResolvedValue(undefined);
  mocks.readResearcherPaused.mockReset().mockResolvedValue(false);
  mocks.rawQuery.mockReset().mockImplementation(async (sql: string) =>
    sql.includes("FROM claims")
      ? [{ id: CLAIM, text: "The claim.", domains: [] }]
      : sql.includes("FROM grants g JOIN budget_jobs")
        ? [{ id: "grant-1", budget_job_id: "job-1", budget: mocks.grantBudget }]
        : []
  );
  mocks.grantBudget = 100_000_000;
  mocks.grantCommitted = 0;
  mocks.openResearchRun.mockImplementation(async (input: Record<string, unknown>) => ({
    id: "run-1",
    claim_id: input.claimId,
    grant_id: input.grantId,
    task: input.task,
    model: input.model,
    model_tier: input.modelTier,
    effort: input.effort,
    include_constitution: input.includeConstitution,
    ceiling_micro_usd: input.ceilingMicroUsd,
    notebook: {},
  }));
  mocks.closeResearchRun.mockImplementation(async (_id: string, input: Record<string, unknown>) => ({
    id: "run-1",
    notebook: { "thread 1": "x" },
    ...input,
  }));
  mocks.config.researcherEnabled = true;
  mocks.openExamination.mockReset();
  mocks.linkResearchRun.mockClear();
});

describe("definitions", () => {
  it("offers reading runs to every agent and funding requests with a mandate; nothing launches research inline", () => {
    expect(getResearchToolDefinitions().map((t) => t.name)).toEqual(["get_research_run"]);
    expect(createResearchTools().definitions.map((t) => t.name)).toEqual(["get_research_run"]);
    expect(createResearchTools({ grantId: "g-1" }).definitions.map((t) => t.name)).toEqual([
      "get_research_run",
      "fund_request",
    ]);
  });

  it("tells whoever writes the brief what the Researcher can use, query_sql included (#847)", async () => {
    const { getSpendToolDefinitions } = await import("../../../../src/llm/tools/spend-tools.js");
    const commission = getSpendToolDefinitions().find((t) => t.name === "commission")!;
    expect(commission.description).toContain(
      "The researcher's tools are web search, read_page, read_arxiv_source (the TeX, tables and data files of an arXiv paper's source), the graph's read tools, query_sql"
    );
    expect(commission.description).toMatch(/code-execution sandbox/);
    // Which tiers can look at a figure (#912), beside which can run code.
    expect(commission.description).toMatch(/look at a figure by its image URL \(view_image\)/);
  });

  it("says in fund_request that the run works to the budget given, not to the quote (#885)", async () => {
    const { getFundRequestToolDefinition } = await import("../../../../src/llm/tools/research-tools.js");
    const d = getFundRequestToolDefinition().description!;
    expect(d).toContain("The run works to the budget you give here, not to the quote");
    expect(d).toContain("A budget below the quote is accepted, and the result says so plainly");
    expect(d).toContain("funded at $X of a $Y quote");
  });
});

describe("get_research_run", () => {
  it("returns any run the label reads, with its report and notebook, whoever asks", async () => {
    mocks.getResearchRun.mockResolvedValue({
      id: RUN, claim_id: CLAIM, grant_id: null, requested_by: "claim_steward", task: BRIEF, model: "m", model_tier: "cheap",
      status: "completed", spent_micro_usd: 123_456, turns: 3, tools: ["report"], started_at: new Date(0),
      finished_at: new Date(1), report: { answer: "a" }, notebook: { n: "x" }, error: null,
    });
    const tools = createResearchTools();
    const out = JSON.parse((await tools.execute("get_research_run", { research_run_id: RUN }))!);
    expect(out.success).toBe(true);
    expect(out.research_run.spent_usd).toBe(0.12);
    expect(out.research_run.report).toEqual({ answer: "a" });
    expect(out.research_run.notebook).toEqual({ n: "x" });
    // A mandate's agent reads the same run, and another node's Steward reads it as this one does.
    const grantmaker = createResearchTools({ grantId: "grant-1" });
    expect(JSON.parse((await grantmaker.execute("get_research_run", { research_run_id: RUN }))!).success).toBe(true);
    expect(JSON.parse(await readResearchRun({ research_run_id: RUN })).success).toBe(true);
    // A malformed id is refused before it reaches the database.
    const calls = mocks.getResearchRun.mock.calls.length;
    expect(JSON.parse((await tools.execute("get_research_run", { research_run_id: "x" }))!).message).toMatch(/not a research run id/);
    expect(mocks.getResearchRun.mock.calls.length).toBe(calls);
    // A run the label does not read is not found.
    mocks.getResearchRun.mockResolvedValueOnce(null);
    const missing = JSON.parse((await tools.execute("get_research_run", { research_run_id: RUN }))!);
    expect(missing.success).toBe(false);
    expect(missing.message).toMatch(/read at this run's label/);
  });
});
