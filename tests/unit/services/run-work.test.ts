import { describe, it, expect } from "vitest";
import { tallyRunWork, runWorkOf, type RunWorkTally } from "../../../src/services/run-work.js";
import { toAssessmentWork } from "../../../src/services/assessment-work-service.js";

const trace = (): { work?: RunWorkTally } => ({});

describe("a run's work", () => {
  it("is null for a run that called no tool", () => {
    expect(runWorkOf(trace())).toBeNull();
  });

  it("counts a document once however many windows of it were read, and not a read that failed", () => {
    const t = trace();
    tallyRunWork(
      t,
      [
        { name: "read_page", input: { url: "https://a.example/paper" }, output: '{"text":"..."}' },
        { name: "read_page", input: { url: "https://a.example/paper", offset: 20000 }, output: '{"text":"..."}' },
        { name: "read_page", input: { url: "https://a.example/paper#sec2" }, output: '{"text":"..."}' },
        { name: "read_page", input: { url: "https://b.example/gone" }, output: "Error: 404" },
        { name: "read_page", input: { url: "https://c.example/blocked" }, output: '{"error":"not reachable"}' },
        { name: "get_source_document", input: { source_id: "s1" }, output: '{"text":"..."}' },
        { name: "get_claim", input: { claim_id: "x" }, output: "{}" },
      ],
      undefined
    );
    expect(runWorkOf(t)).toMatchObject({ documents_opened: 2, searches: 0, petitions: 0, budget_micro_usd: null, spent_micro_usd: null });
  });

  it("counts searches of both kinds and every petition, and reads the budget as it stands at the end", () => {
    const t = trace();
    const budget = { microUsd: 1_000_000, meter: { billedMicroUsd: 100_000 } };
    tallyRunWork(t, [{ name: "web_search", input: { query: "q" }, output: "[]" }], budget, 2);
    tallyRunWork(t, [{ name: "petition_mandate", input: {}, output: '{"ok":false}' }], budget);
    budget.microUsd = 1_500_000;
    budget.meter.billedMicroUsd = 1_200_000;
    expect(runWorkOf(t)).toEqual({
      budget_micro_usd: 1_500_000,
      spent_micro_usd: 1_200_000,
      documents_opened: 0,
      searches: 3,
      petitions: 1,
    });
  });
});

describe("the work a reader is shown", () => {
  it("is null where the run kept none", () => {
    expect(toAssessmentWork(null)).toBeNull();
  });

  it("says a pass spent its whole budget only when it did", () => {
    const base = { documents_opened: 1, searches: 0, petitions: 0 };
    expect(toAssessmentWork({ ...base, budget_micro_usd: 1000, spent_micro_usd: 1000 })!.spent_all).toBe(true);
    expect(toAssessmentWork({ ...base, budget_micro_usd: 1000, spent_micro_usd: 400 })!.spent_all).toBe(false);
    expect(toAssessmentWork({ ...base, budget_micro_usd: null, spent_micro_usd: null })).toMatchObject({
      spent_owls: null,
      budget_owls: null,
      spent_all: false,
    });
  });
});
