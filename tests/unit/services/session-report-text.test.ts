/**
 * How a session's report reads as a document (session-report-text.ts): its
 * title, its fields as markdown sections the segmenter divides, and the
 * files its findings rest on filed with it.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));

import { reportFiles, reportSections, reportTitle, reportWithoutFileText } from "../../../src/services/session-report-text.js";
import { renderEvalReport, type EvalSessionRow } from "../../../src/services/eval-session-service.js";
import { segmentText } from "../../../src/services/source-segment-service.js";

const BRIEF =
  "Task: test whether Minerval's Claim Stewards assess claims about Minerval differently from, or less accurately than, otherwise comparable claims. Use a name swap.";

describe("reportTitle", () => {
  it("is the session's own title where it gave one", () => {
    expect(reportTitle("Eval", { title: "  Does the Steward judge claims about Minerval differently?  " }, BRIEF)).toBe(
      "Does the Steward judge claims about Minerval differently?"
    );
  });

  it("else the brief's first sentence, its lead label dropped, cut at a word and never mid-word", () => {
    const t = reportTitle("Eval", { outcome: "x" }, BRIEF);
    expect(t.startsWith("Eval report: test whether Minerval's Claim Stewards")).toBe(true);
    expect(t).not.toMatch(/Task:|[0-9a-f]{8}-/);
    expect(t.endsWith("…")).toBe(true);
    expect(t.slice(0, -1)).toMatch(/\w$/);
    expect(reportTitle("Experiment", null, "Replicate the sycophancy result.")).toBe("Experiment report: Replicate the sycophancy result");
  });
});

describe("the report as markdown", () => {
  const report = {
    title: "Name swap",
    outcome: "No difference.\n\nThe name moves single claims a little.",
    findings: [
      { headline: "No shift", finding: "Shift +0.005.", rests_on: "analysis.json" },
      { finding: "## A heading the session wrote\n\nCost 11% more.", rests_on: "results/*.jsonl" },
    ],
    eval_design: "Pairs.",
    scorecards: "| Arm | Shift |\n|---|---|\n| All | +0.005 |",
    files: [
      { path: "RESULTS.md", text: "# Results\n\nTable here." },
      { path: "analysis.json", text: '{"a": "```"}' },
      { path: "big.bin", note: "it is not a text file" },
    ],
  };

  it("puts each field under its own heading, each finding under its headline, and leaves out what is empty", () => {
    const text = reportSections(report, [
      ["outcome", "Outcome"],
      ["findings", "Findings"],
      ["eval_design", "How it was measured"],
      ["scorecards", "Scores"],
      ["open_questions", "What remains open"],
    ]);
    expect(text).toContain("## Outcome\n\nNo difference.");
    expect(text).toContain("### 1. No shift\n\nShift +0.005.\n\nRests on: analysis.json");
    expect(text).toContain("### 2. Finding 2");
    // The session's own heading nests below the finding's.
    expect(text).toContain("##### A heading the session wrote");
    expect(text).not.toContain("What remains open");
  });

  it("files markdown files as markdown, others fenced as written, and says why a file is not filed", () => {
    const text = reportFiles(report.files, true, "the checkout");
    expect(text).toContain("## Files the findings rest on");
    expect(text).toContain("### RESULTS.md\n\n#### Results");
    expect(text).toContain('````\n{"a": "```"}\n````');
    expect(text).toContain("### big.bin\n\nNot filed: it is not a text file.");
    expect(reportFiles(report.files, false, "x")).toBe("The files its findings rest on are filed with the report: RESULTS.md, analysis.json, big.bin.");
  });

  it("the session's record shows each file by path, not its text", () => {
    expect(reportWithoutFileText(report)!.files).toEqual([{ path: "RESULTS.md" }, { path: "analysis.json" }, { path: "big.bin", note: "it is not a text file" }]);
  });

  it("renders a session's report the segmenter divides into its sections, the outcome once", () => {
    const row = {
      id: "f0673d4d-58c0-4a6f-af8d-f31084896a06",
      status: "completed",
      model: "claude-opus-5-5",
      requested_by: "person",
      spent_micro_usd: 120_030_000,
      ceiling_micro_usd: 200_000_000,
      hosting_micro_usd: 380_000,
      branch: "eval/f0673d4d",
      head_sha: "191f0ed691c2aaaa",
      source_ids: [],
      run_id: "run-1",
      report,
      error: null,
    } as unknown as EvalSessionRow;
    const text = renderEvalReport(row);
    expect(text.match(/No difference\./g)).toHaveLength(1);
    expect(text).not.toContain('"outcome"');
    const sections = segmentText(text, { markedHeadingsOnly: true })
      .filter((s) => s.kind === "section" && s.parent === null)
      .map((s) => s.label);
    expect(sections).toEqual(["Outcome", "Findings", "How it was measured", "Scores", "Files the findings rest on", "About this session"]);
    expect(text).toContain("Its code changes are on branch eval/f0673d4d (191f0ed691c2)");
    // Delivered to an inbox, the files are named, not filed.
    const delivered = renderEvalReport(row, { files: false });
    expect(delivered).not.toContain("Table here.");
    expect(delivered).toContain("RESULTS.md");
  });
});
