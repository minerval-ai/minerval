import { describe, expect, it } from "vitest";
import { renderResearchReport } from "../../../src/services/research-commission-service.js";

const ANSWER = "The effect is about half the size the abstract states, on the paper's own Table 3.";

describe("a research report as it is delivered (#1396)", () => {
  const text = renderResearchReport({
    id: "11111111-1111-1111-1111-111111111111",
    status: "done",
    spent_micro_usd: 4_000_000,
    ceiling_micro_usd: 10_000_000,
    notebook: { threads: "x" },
    error: null,
    report: {
      outcome: "partly_answered",
      answer: ANSWER,
      findings: [{ finding: "Table 3 reports d = 0.21.", evidence: "Table 3, row 2: 0.21 (0.08)", confidence: 0.9 }],
      sources_consulted: [
        { title: "The paper", url: "https://arxiv.org/abs/2609.08789v2", what_it_showed: "the table", read_fully: true },
        { title: "A reply", what_it_showed: "a critique", read_fully: false },
      ],
      provenance_recorded: "none",
      caveats: "The supplement was not reachable.",
      what_would_change: "A preregistered replication.",
      suggested_next_steps: "Commission a replication.",
    },
  });

  it("carries the answer once and no JSON", () => {
    expect(text.split(ANSWER).length - 1).toBe(1);
    expect(text).not.toContain("The full report");
    expect(text).not.toContain('"answer"');
  });

  it("gives the findings with their evidence, and the sources with whether each was read whole", () => {
    expect(text).toContain("Outcome: partly answered.");
    expect(text).toContain("1. Table 3 reports d = 0.21. (confidence 0.9)\n   Evidence: Table 3, row 2: 0.21 (0.08)");
    expect(text).toContain("- The paper (https://arxiv.org/abs/2609.08789v2), read whole: the table");
    expect(text).toContain("- A reply, read in excerpt: a critique");
    expect(text).toContain("Caveats: The supplement was not reachable.");
    expect(text).toContain("What would change it: A preregistered replication.");
  });

  it("gives a request run's own fields once, under their names", () => {
    const t = renderResearchReport({
      id: "22222222-2222-2222-2222-222222222222", status: "done", spent_micro_usd: 0, ceiling_micro_usd: 1, notebook: {}, error: null,
      report: { outcome: "answered", answer: "a", findings: [], sources_consulted: [], request_outcome: "met" },
    });
    expect(t).toContain("request outcome: met");
  });
});
